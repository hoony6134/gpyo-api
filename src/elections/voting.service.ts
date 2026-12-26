import { Injectable } from "@nestjs/common";
import { token as blindToken } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { sha256Hex } from "../common/canonical.js";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../common/errors.js";
import { isUniqueViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import type { MyOpenBallot, TurnoutResponse } from "./dto.js";
import { electionJsonOf, SMALL_ELECTORATE } from "./elections.service.js";
import { openIssuerSecret } from "./issuer-key.js";
import { turnoutCounts } from "./open-electorate.js";
import { effectiveStatus, milestoneProgress, milestonesOf, pct, quorumOf, type Rules } from "./status.js";

const ACCOUNT_USED: unique symbol = Symbol("ACCOUNT_USED");

/**
 * 비밀투표의 발급 시각은 날짜까지만 적는다(한국 시간 자정으로 내림). 공개 게시판의 표에는 순서가 있어서, 선거인마다 발급 시각을
 * 밀리초로 적어 두면 DB 를 읽을 수 있는 사람이 "k 번째로 받은 사람 = k 번째 표"로 짝지을 수 있다(웹은 받자마자 표를 낸다).
 * 투표율·개표 기준은 "받았는가"만 세므로 영향이 없다. 본인 화면의 tokenIssuedAt 도 같은 값(그날 0시)이 된다.
 */
export const ISSUED_AT_GRANULARITY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 3_600_000;
export const coarseIssuedAt = (now: Date): Date =>
  new Date(Math.floor((now.getTime() + KST_OFFSET_MS) / ISSUED_AT_GRANULARITY_MS) * ISSUED_AT_GRANULARITY_MS - KST_OFFSET_MS);

/** 이 계정이 이 선거에서 지금의 학번이 아닌 다른 선거인의 행으로 이미 투표권을 받았는가(기명투표는 표를 냈는가) */
const claimedByAccount = async (tx: Tx, electionId: string, userId: string, studentId: string): Promise<boolean> =>
  (await tx.electorateEntry.count({ where: { electionId, userId, tokenIssuedAt: { not: null }, studentId: { not: studentId } } })) > 0;

@Injectable()
export class VotingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /**
   * 투표권 발급. 선거인이고, 투표 중이고, 아직 받지 않았을 때만 가린 값에 서명한다.
   *
   * - "아직 받지 않았다"의 확인과 발급 기록은 조건부 UPDATE 한 번으로 한다(tokenIssuedAt IS NULL 인 행만 바뀐다).
   *   적는 값은 발급한 날짜까지만이다(coarseIssuedAt): 정확한 시각은 어디에도 남기지 않는다.
   *   동시에 여러 요청이 와도 한 요청만 행을 바꾸고 나머지는 409 를 받는다.
   * - 가린 값과 서명은 어디에도 저장하지 않고 로그에도 남기지 않는다. 가린 값의 SHA-256 만 선거인 행에 적어 둔다(blindedHash).
   * - 응답을 받지 못한 유권자는 같은 가린 값으로 다시 요청하면 같은 서명을 다시 받는다. RSA 블라인드 서명은 같은 입력에 같은 값이
   *   나오므로 토큰이 늘지 않고, 발급 수도 그대로다. 다른 가린 값으로 다시 요청하면 지금처럼 409 TOKEN_ALREADY_ISSUED 다.
   *   가린 값은 토큰과 무관하게 고르게 뽑힌 값이라, 그 해시로는 어느 표가 누구 것인지 알 수 없다. 마감하면 지운다.
   * - 감사 로그에는 "이 선거에서 발급이 한 건 있었다"만 남긴다. 누가 받았는지는 선거인 명부의 tokenIssuedAt 에만 있다.
   * - 한 계정(User)은 한 선거에서 선거인 한 명의 투표권만 받는다. 로그인할 때마다 계정의 학번이 ID 토큰의 값으로 바뀌므로,
   *   학번이 달라진 같은 계정이 다른 선거인의 행으로 또 받으려 하면 409 ACCOUNT_ALREADY_ISSUED 로 거절한다.
   *   같은 조건을 부분 유일 인덱스(ElectorateEntry_one_issuance_per_account)가 DB 에서도 지킨다.
   */
  async issueToken(user: RequestUser, electionId: string, blindedHex: string): Promise<{ blindSig: string }> {
    const e = await this.prisma.election.findUnique({ where: { id: electionId } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const deny = (reason: string, withActor: boolean) =>
      this.audit.append({ actorId: withActor ? user.id : null, action: "token.issue.denied", resourceType: "ELECTION", resourceId: electionId, detail: { reason } });

    // 명부 없는 선거: 로그인 문턱(학번이 인증된 학부생)을 넘은 사람은 누구나 받는다. 참여 기록은 발급할 때 생긴다.
    const openMode = e.electorateMode === "OPEN" && e.status !== "DRAFT";
    const studentId = user.studentId;
    const entry = studentId
      ? await this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId } } })
      : null;
    if (!studentId || (!openMode && !entry) || entry?.ineligibleAt) {
      await deny("NOT_ELIGIBLE", true);
      throw forbidden(openMode ? "학번이 인증된 계정만 참여할 수 있습니다." : "이 선거의 선거인 명부에 없습니다.", "NOT_ELIGIBLE");
    }
    // 엄격 모드(ROSTER_EMAIL_STRICT): 명부에 적힌 메일과 로그인한 계정의 메일이 같아야 한다
    if (entry && entry.source !== "LOGIN" && !this.config.rosterEmailAccepts(entry.email, user.email)) {
      await deny("ROSTER_EMAIL_MISMATCH", true);
      throw forbidden("선거인 명부에 적힌 메일 주소와 로그인한 계정의 메일 주소가 다릅니다. 선거 관리자에게 문의해 주세요.", "NOT_ELIGIBLE");
    }
    const now = this.clock.now();
    if (effectiveStatus(e, now) !== "OPEN") {
      await deny("NOT_OPEN", false);
      throw conflict("ELECTION_NOT_OPEN", "지금은 투표 시간이 아닙니다.");
    }
    const issuedAt = coarseIssuedAt(now);
    // 기명투표에는 투표권(익명 토큰)이 없다
    if (e.ballotType !== "SECRET") throw badRequest("기명투표는 투표권을 발급하지 않습니다.", "OPEN_BALLOT");
    const pub = electionJsonOf(e)!.issuerKey;
    const n = BigInt("0x" + pub.n);
    const len = Math.ceil(n.toString(2).length / 8);
    if (blindedHex.length !== len * 2) throw badRequest("가린 값의 길이가 발급 키와 맞지 않습니다.", "INVALID_BLINDED");
    const blinded = Uint8Array.from(Buffer.from(blindedHex, "hex"));
    const blindedHash = sha256Hex(blinded);

    const issued = await this.prisma.$transaction<string | null | typeof ACCOUNT_USED>(async (tx) => {
      // 투표 시작 전 명부 수정과 겹치지 않게 선거 행을 공유 잠금으로 잡는다(발급끼리는 서로 막지 않는다)
      await tx.$queryRaw`SELECT "id" FROM "Election" WHERE "id" = ${electionId} FOR SHARE`;
      // 이 계정이 이 선거에서 다른 학번의 행으로 이미 받았는가
      if (await claimedByAccount(tx, electionId, user.id, studentId)) return ACCOUNT_USED;
      // 명부 없는 선거는 (선거, 학번) 유일 제약으로 한 사람에게 한 번만 발급한다. 이미 있으면 한 줄도 들어가지 않는다.
      const claimed = entry
        ? await tx.electorateEntry.updateMany({
            where: { id: entry.id, tokenIssuedAt: null, ineligibleAt: null },
            data: { tokenIssuedAt: issuedAt, userId: user.id, blindedHash },
          })
        : await tx.electorateEntry.createMany({
            data: [{ electionId, studentId, name: user.name, source: "LOGIN", userId: user.id, tokenIssuedAt: issuedAt, blindedHash }],
            skipDuplicates: true,
          });
      let retry = false;
      if (claimed.count !== 1) {
        // 이미 받았다. 같은 계정이 같은 가린 값으로 다시 요청한 것이면 응답을 받지 못한 것이다: 같은 값에 다시 서명해 돌려준다.
        const mine = await tx.electorateEntry.findUnique({
          where: { electionId_studentId: { electionId, studentId } }, select: { userId: true, tokenIssuedAt: true, ineligibleAt: true, blindedHash: true },
        });
        if (!mine?.tokenIssuedAt || mine.ineligibleAt || mine.userId !== user.id || mine.blindedHash !== blindedHash) return null;
        retry = true;
      }
      const key = await tx.issuerKey.findUniqueOrThrow({ where: { electionId } });
      const d = openIssuerSecret(this.config.issuerKek, electionId, key.enc);
      let sig: Uint8Array;
      try {
        sig = blindToken.blindSign({ n, e: BigInt("0x" + pub.e), d }, blinded);
      } catch {
        // 예외가 나가면 트랜잭션이 취소되어 발급 기록도 남지 않는다
        throw badRequest("가린 값이 올바르지 않습니다.", "INVALID_BLINDED");
      }
      // 다시 준 것은 발급 건수에 넣지 않는다: "token.issue" 의 수는 발급한 투표권의 수와 같아야 한다
      await this.audit.append({ actorId: null, action: retry ? "token.issue.retry" : "token.issue", resourceType: "ELECTION", resourceId: electionId }, tx);
      return Buffer.from(sig).toString("hex");
    }).catch((err: unknown): typeof ACCOUNT_USED => {
      // 같은 계정의 두 요청이 서로 다른 학번으로 동시에 들어왔다: 인덱스가 늦은 쪽을 막는다
      if (isUniqueViolation(err)) return ACCOUNT_USED;
      throw err;
    });
    if (issued === ACCOUNT_USED) {
      // 누가 시도했는지 남긴다: 한 계정이 여러 선거인의 투표권을 받으려 한 흔적이다
      await deny("ACCOUNT_ALREADY_ISSUED", true);
      throw conflict("ACCOUNT_ALREADY_ISSUED", "이 계정으로 이미 이 선거의 투표권을 받았습니다.");
    }
    const blindSig = issued;
    if (blindSig === null) {
      // 발급을 기다리는 사이에 명부에서 빠졌을 수 있다
      const still = await this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId } }, select: { ineligibleAt: true } });
      if (!still || still.ineligibleAt) {
        await deny("NOT_ELIGIBLE", true);
        throw forbidden("이 선거의 선거인 명부에 없습니다.", "NOT_ELIGIBLE");
      }
      await deny("ALREADY_ISSUED", false);
      throw conflict("TOKEN_ALREADY_ISSUED", "이미 투표권을 받았습니다.");
    }
    return { blindSig };
  }

  /**
   * 기명투표의 표를 낸다. 누가 무엇을 골랐는지 OpenBallot 에 그대로 저장한다(암호화도, 투표함도 쓰지 않는다).
   *
   * - 선거인이고, 투표 중이고, 기명투표인 선거에서만.
   * - 재투표를 허용한 선거면 투표 중에 다시 내서 바꿀 수 있고 마지막 선택만 남는다. 허용하지 않았으면 두 번째는 409 ALREADY_VOTED.
   * - 처음 낼 때 명부의 tokenIssuedAt 을 찍는다. 투표율·개표 기준은 비밀투표와 같은 방식으로 센다.
   * - 감사 로그에는 "표가 한 건 들어왔다"만 남긴다. 선택은 적지 않는다.
   */
  async castOpen(user: RequestUser, electionId: string, choices: number[]): Promise<MyOpenBallot> {
    const e = await this.prisma.election.findUnique({
      where: { id: electionId }, include: { contests: { orderBy: { order: "asc" }, include: { _count: { select: { options: true } } } } },
    });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const deny = (reason: string) =>
      this.audit.append({ actorId: user.id, action: "openballot.cast.denied", resourceType: "ELECTION", resourceId: electionId, detail: { reason } });
    const openMode = e.electorateMode === "OPEN" && e.status !== "DRAFT";
    const studentId = user.studentId;
    const found = studentId
      ? await this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId } } })
      : null;
    if (!studentId || (!openMode && !found) || found?.ineligibleAt) {
      await deny("NOT_ELIGIBLE");
      throw forbidden(openMode ? "학번이 인증된 계정만 참여할 수 있습니다." : "이 선거의 선거인 명부에 없습니다.", "NOT_ELIGIBLE");
    }
    // 엄격 모드(ROSTER_EMAIL_STRICT): 명부에 적힌 메일과 로그인한 계정의 메일이 같아야 한다
    if (found && found.source !== "LOGIN" && !this.config.rosterEmailAccepts(found.email, user.email)) {
      await deny("ROSTER_EMAIL_MISMATCH");
      throw forbidden("선거인 명부에 적힌 메일 주소와 로그인한 계정의 메일 주소가 다릅니다. 선거 관리자에게 문의해 주세요.", "NOT_ELIGIBLE");
    }
    if (e.ballotType !== "OPEN") throw badRequest("비밀투표는 투표함으로 표를 냅니다.", "NOT_OPEN_BALLOT");
    const now = this.clock.now();
    if (effectiveStatus(e, now) !== "OPEN") {
      await deny("NOT_OPEN");
      throw conflict("ELECTION_NOT_OPEN", "지금은 투표 시간이 아닙니다.");
    }
    if (choices.length !== e.contests.length || choices.some((c, k) => c >= e.contests[k]._count.options)) {
      throw badRequest("문항마다 선택지를 하나씩 골라 주세요.", "INVALID_CHOICES");
    }
    const revote = (e.rules as Rules).revote === true;
    let cast: MyOpenBallot | null;
    try {
      cast = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Election" WHERE "id" = ${electionId} FOR SHARE`;
        const existing = await tx.openBallot.findUnique({ where: { electionId_userId: { electionId, userId: user.id } } });
        if (existing && !revote) return null;
        // 명부 없는 선거는 처음 표를 낼 때 참여 기록이 생긴다
        if (!found) {
          await tx.electorateEntry.createMany({
            data: [{ electionId, studentId, name: user.name, source: "LOGIN", userId: user.id, tokenIssuedAt: now }], skipDuplicates: true,
          });
        }
        const entry = found ?? (await tx.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId, studentId } } }));
        // 한 계정은 한 선거에서 선거인 한 명의 자리만 쓴다 (issueToken 과 같은 규칙)
        if (await claimedByAccount(tx, electionId, user.id, studentId)) throw forbidden("이 계정으로 이미 이 선거에 참여했습니다.", "ACCOUNT_ALREADY_ISSUED");
        // 제외되지 않았고 다른 계정이 이미 쓴 행이 아닐 때만 표를 받는다
        const claimed = await tx.electorateEntry.updateMany({
          where: { id: entry.id, ineligibleAt: null, OR: [{ userId: null }, { userId: user.id }] },
          data: { userId: user.id, ...(entry.tokenIssuedAt ? {} : { tokenIssuedAt: now }) },
        });
        if (claimed.count !== 1) throw forbidden("이 선거의 선거인 명부에 없습니다.", "NOT_ELIGIBLE");
        if (existing) await tx.openBallot.update({ where: { id: existing.id }, data: { choices, createdAt: now } });
        else await tx.openBallot.create({ data: { electionId, userId: user.id, choices, createdAt: now } });
        await this.audit.append({
          actorId: null, action: existing ? "openballot.recast" : "openballot.cast", resourceType: "ELECTION", resourceId: electionId,
        }, tx);
        return { choices, castAt: now };
      });
    } catch (err) {
      // 같은 사람의 첫 표가 동시에 두 번 들어왔다: 먼저 들어간 것만 남는다
      if (!isUniqueViolation(err)) throw err;
      cast = null;
    }
    if (!cast) {
      await deny("ALREADY_VOTED");
      throw conflict("ALREADY_VOTED", "이미 투표했습니다. 이 선거는 다시 투표할 수 없습니다.");
    }
    return cast;
  }

  /** 내가 낸 기명 표. 본인만 본다. */
  async myOpenBallot(user: RequestUser, electionId: string): Promise<MyOpenBallot> {
    const b = await this.prisma.openBallot.findUnique({ where: { electionId_userId: { electionId, userId: user.id } } });
    return { choices: (b?.choices as number[] | undefined) ?? null, castAt: b?.createdAt ?? null };
  }

  /**
   * 투표율. 선거의 공개 범위(visibility)를 지난 사람에게, 투표율의 공개 범위를 한 번 더 적용한다: NONE → 404, ELECTORATE → 로그인한 선거인만, PUBLIC → 누구나.
   * 값은 TurnoutSnapshot 에 두고 turnoutRefreshMin 분이 지나야 다시 계산한다(0 = 매번, -1 = 마감 후에만).
   * 마감 뒤에는 한 번 더 계산해 최종값으로 굳힌다. 선거인이 30명 미만이면 인원수를 빼고 비율만 준다.
   */
  async turnout(user: RequestUser | undefined, electionId: string): Promise<TurnoutResponse> {
    const e = await this.prisma.election.findUnique({ where: { id: electionId } });
    if (!e || e.status === "DRAFT" || e.turnoutVisibility === "NONE") throw notFound("투표율 페이지가 없습니다.");
    if (e.turnoutVisibility === "ELECTORATE") {
      if (!user) throw unauthorized();
      const entry = user.studentId
        ? await this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId: user.studentId } } })
        : null;
      const anyone = e.electorateMode === "OPEN" && !!user.studentId;
      if (!anyone && (!entry || entry.ineligibleAt)) throw forbidden("선거인만 볼 수 있는 페이지입니다.", "NOT_ELIGIBLE");
    }

    const now = this.clock.now();
    const status = effectiveStatus(e, now);
    const closed = now >= e.closesAt;
    let snap = await this.prisma.turnoutSnapshot.findUnique({ where: { electionId } });
    const stale =
      !snap ||
      (closed
        ? snap.computedAt < e.closesAt // 마감 뒤 최종값을 아직 계산하지 않았다
        : e.turnoutRefreshMin === 0 || (e.turnoutRefreshMin > 0 && now.getTime() - snap.computedAt.getTime() >= e.turnoutRefreshMin * 60_000));
    if (stale) {
      const c = await turnoutCounts(this.prisma, e);
      const data = { electorate: c.electorate, voted: c.issued, invalid: c.invalid, computedAt: now };
      try {
        snap = await this.prisma.turnoutSnapshot.upsert({ where: { electionId }, create: { electionId, ...data }, update: data });
      } catch (err) {
        // 첫 계산이 동시에 두 번 일어났다: 먼저 들어간 값을 쓴다
        if (!isUniqueViolation(err)) throw err;
        snap = await this.prisma.turnoutSnapshot.findUniqueOrThrow({ where: { electionId } });
      }
    }
    const s = snap!;
    // 명부 없는 선거에서 무효로 표시한 참여자는 투표율, 개표 기준, 마일스톤에서 뺀다. 명부 방식에서는 늘 0 이다.
    const valid = s.voted - s.invalid;
    const openMode = e.electorateMode === "OPEN";

    const extensions = await this.prisma.extension.count({ where: { electionId } });
    const small = s.electorate < SMALL_ELECTORATE;
    // "마감 후에만": 마감 전에는 선거인 수만 알려 준다.
    // 선거인이 적은 선거도 마감 전에는 같은 방식으로 감춘다: 인원수를 빼도 투표율(%)이 한 표마다 1/선거인 수씩 올라
    // 선거인 수와 투표한 사람 수가 그대로 드러나고, 누가 방금 투표했는지 지켜볼 수 있기 때문이다.
    const hidden = (e.turnoutRefreshMin < 0 || small) && !closed;
    const q = hidden ? { quorumPct: quorumOf(e.rules as Rules, s.electorate, 0).quorumPct, quorumMet: null } : quorumOf(e.rules as Rules, s.electorate, valid);
    // 마일스톤: 투표율을 감추는 동안에는 도달 여부도 알리지 않고, 인원수를 감추는 선거에서는 남은 사람 수를 알리지 않는다
    const milestones = milestoneProgress(milestonesOf(e.rules as Rules), s.electorate, valid).map((m) => ({
      percent: m.percent, ...(m.label ? { label: m.label } : {}),
      reached: hidden ? null : m.reached,
      ...(small || hidden ? {} : { remaining: m.remaining }),
    }));
    return {
      ...(small ? {} : { electorate: s.electorate }),
      ...(small || hidden ? {} : { voted: s.voted }),
      ...(openMode ? { electorateMode: "OPEN" as const, electorateNote: e.electorateNote } : {}),
      ...(openMode && !small && !hidden ? { invalid: s.invalid, valid } : {}),
      pct: hidden ? null : pct(valid, s.electorate),
      quorumPct: q.quorumPct,
      quorumMet: q.quorumMet,
      status,
      visibility: e.visibility,
      turnoutVisibility: e.turnoutVisibility,
      closesAt: e.closesAt,
      ...(extensions > 0 ? { extensions } : {}),
      ...(milestones.length > 0 ? { milestones } : {}),
      updatedAt: hidden ? null : s.computedAt,
    };
  }
}
