import { randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { type Election, type ElectionVisibility, Prisma } from "@prisma/client";
import { electionKey, type ElectionJson, keyMode, ristretto, scheme, token as blindToken, trusteeCtx } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { BoxClient, type BoxHead } from "../box/box-client.js";
import { canonicalJson, sha256Hex } from "../common/canonical.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../common/errors.js";
import { isForeignKeyViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import { ELECTION_MANAGE_PERMISSIONS, ORG_LOCK_KEY, type Permission } from "../rbac/permissions.js";
import { grantAllows, RbacService } from "../rbac/rbac.service.js";
import { contentHash } from "../rosters/roster-parser.js";
import type {
  ClosingBlockDto, ClosingDto, ClosingResponse, ContestInput, CreateElectionRequest, ElectionAdminView, ElectionDetail, ElectionListItem, ElectionOrgDto, ForcedTallyDto, KeyModeDto, PatchElectionRequest, TrusteeKeyDto,
  TrusteeKeyRequest,
} from "./dto.js";
import { expireFreezeRequest } from "./freeze-request.js";
import { sealIssuerSecret } from "./issuer-key.js";
import { keygenOf, keygenPublicKey, keygenStatus, MAX_TRUSTEES, MIN_THRESHOLD, orderedKeygen } from "./keygen.js";
import { KeygenService } from "./keygen.service.js";
import { checkOptionDetail, materialsOf } from "./materials.js";
import { openRosterHash, turnoutCounts } from "./open-electorate.js";
import { WIN_RULE_KINDS, WIN_SUBJECTS } from "./outcome.js";
import { checkBallotSize, contestJson, orderedContest, rankedSettings } from "./ranked.js";
import { VISIBILITY_SETTLED, VISIBILITY_WIDTH } from "./visibility.js";
import { APPROVAL_KINDS, approvalsBeyondProposer, effectiveStatus, errorAllowance, MAX_APPROVERS, parseMilestones, quorumOf, type Rules } from "./status.js";

/** 선거인이 이보다 적으면 실시간 투표율을 고를 수 없고, 투표율 페이지에서 인원수를 감춘다 (DESIGN 8.7). */
export const SMALL_ELECTORATE = 30;

/** 비밀투표의 개표 위원 수의 아래 한도. 한 명이면 그 위원 혼자 모든 표를 열 수 있다 (문턱 방식의 MIN_THRESHOLD 와 같은 이유). */
export const MIN_TRUSTEES = 2;

/**
 * 개표 위원과 겸하면 안 되는 권한: 위원을 정하거나(초안 수정·확정·권한 부여) 누가 언제 투표했는지 볼 수 있는(참여 현황·명단) 권한.
 * 이 권한을 가진 위원들만으로 표를 열 수 있으면, 같은 사람이 "누가 투표했는지"와 "그 표의 내용"을 함께 알 수 있다.
 */
export const TRUSTEE_CONFLICT_PERMISSIONS: readonly Permission[] = ["election.edit", "election.freeze", "electorate.participation", "turnout.view_names", "grant.manage"];

/** 선거 정의의 지문: SHA-256("gpyo/election|" + 키를 정렬한 JSON). 유권자·위원·참관인이 같은 선거 정의를 보고 있는지 견주는 값이다. */
export const electionFingerprint = (election: ElectionJson): string => sha256Hex("gpyo/election|" + canonicalJson(election));

/** 위원 키의 지문: SHA-256("gpyo/trustee-key|" + 공개키 16진). 위원이 자기 기기에 보이는 값과 견준다. */
export const trusteeKeyFingerprint = (publicKey: string): string => sha256Hex("gpyo/trustee-key|" + publicKey);

const closingDto = (e: Election): ClosingDto => ({ entries: e.closingEntries!, head: e.closingHead!, recordedAt: e.closingRecordedAt!, issued: e.closingIssued });

const S = scheme(ristretto);
const TX_LONG = { timeout: 60_000, maxWait: 15_000 };

/**
 * DB(jsonb)에서 읽으면 키 순서가 바뀌므로, 밖으로 내보낼 때는 항상 같은 순서로 다시 만든다.
 * 전원 방식의 선거에는 trustees 가, 문턱 방식의 선거에는 그 자리에 keygen(끝난 키 생성 절차의 기록)이 있다. 전원 방식의 모양은 예전과 같다.
 */
export function orderedElectionJson(j: ElectionJson): ElectionJson {
  return {
    id: j.id,
    title: j.title,
    contests: j.contests.map(orderedContest),
    issuerKey: { n: j.issuerKey.n, e: j.issuerKey.e },
    ...(j.keygen ? { keygen: orderedKeygen(j.keygen) } : { trustees: (j.trustees ?? []).map((t) => ({ h: t.h, pok: { c: t.pok.c, z: t.pok.z } })) }),
    allowRevote: j.allowRevote,
  };
}

export const electionJsonOf = (e: Pick<Election, "electionJson">): ElectionJson | null =>
  e.electionJson ? orderedElectionJson(e.electionJson as unknown as ElectionJson) : null;

export const extensionDto = (x: { round: number; startsAt: Date; endsAt: Date; reason: string | null; createdAt: Date }) => ({
  round: x.round, previousClosesAt: x.startsAt, closesAt: x.endsAt, reason: x.reason, decidedAt: x.createdAt,
});

/** 개표 기준에 못 미쳤지만 개표하기로 한 선거면 그 시각과 이유. 아니면 null */
export const forcedTallyOf = (e: Pick<Election, "tallyForcedAt" | "tallyForcedReason">): ForcedTallyDto | null =>
  e.tallyForcedAt ? { decidedAt: e.tallyForcedAt, reason: e.tallyForcedReason ?? "" } : null;

/** 선거를 연 곳. 단체 없이 만든 투표에서는 단체 이름 대신 만든 사람의 이름을 준다. */
const ORG_SELECT = { select: { name: true, verifiedAt: true, personal: true, personalOwner: { select: { name: true } } } } as const;
const orgOf = (o: { name: string; verifiedAt: Date | null; personal: boolean; personalOwner: { name: string } | null }): ElectionOrgDto => ({
  name: o.personal ? (o.personalOwner?.name ?? "") : o.name, verified: !o.personal && o.verifiedAt !== null, personal: o.personal,
});

const personalOpenOnly = () =>
  badRequest("단체 없이 만드는 투표는 로그인한 모든 사용자가 참여하는 방식만 됩니다. 선거인 명부로 하려면 단체를 골라 주세요.", "PERSONAL_OPEN_ONLY");
const notDraft = () => conflict("ELECTION_NOT_DRAFT", "확정된 선거는 바꿀 수 없습니다.");
/** 명단을 확인한 뒤 저장하기 전에 그 명단이 삭제된 경우. 지워진 명단을 가리키는 선거는 만들어지지 않는다. */
const rosterGone = (e: unknown): never => {
  throw isForeignKeyViolation(e) ? notFound("명단 버전을 찾을 수 없습니다.") : e;
};

@Injectable()
export class ElectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly box: BoxClient,
    private readonly keygen: KeygenService,
  ) {}

  /** 선거 행을 잠그고 읽는다. 설정 변경·확정·종료·개표가 서로 끼어들지 못하게 한다. */
  async lock(tx: Tx, id: string): Promise<Election> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Election" WHERE "id" = ${id} FOR UPDATE`;
    if (rows.length === 0) throw notFound("선거를 찾을 수 없습니다.");
    return tx.election.findUniqueOrThrow({ where: { id } });
  }

  // ── 초안 ──

  private checkWindow(opensAt: Date, closesAt: Date) {
    if (!(opensAt < closesAt)) throw badRequest("종료 시각은 시작 시각보다 뒤여야 합니다.", "INVALID_WINDOW");
  }

  /** 행위별 승인자 수. 아는 행위에 1~5 의 정수만, countProposer 는 참·거짓만 받는다. */
  private approvalRulesOf(raw: Record<string, unknown> | undefined): Prisma.InputJsonObject | undefined {
    if (raw === undefined) return undefined;
    const out: Record<string, number | boolean> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === "countProposer" && typeof v === "boolean") out[k] = v;
      else if ((APPROVAL_KINDS as readonly string[]).includes(k) && typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_APPROVERS) out[k] = v;
      else throw badRequest(`다자 승인 설정이 올바르지 않습니다: ${k.slice(0, 40)}. 승인자 수는 1명부터 ${MAX_APPROVERS}명까지입니다.`, "INVALID_APPROVAL_RULES");
    }
    return out;
  }

  private contestRows(contests: ContestInput[]) {
    const rows = contests.map((c, order) => {
      const options = c.options ?? (c.type === "YES_NO" ? [{ label: "찬성" }, { label: "반대" }] : []);
      if (c.winRule !== undefined) {
        const { kind, subject, ...rest } = c.winRule;
        const ok = (WIN_RULE_KINDS as readonly unknown[]).includes(kind) && (subject === undefined || (WIN_SUBJECTS as readonly unknown[]).includes(subject));
        if (!ok || Object.keys(rest).length > 0) throw badRequest("당선·가결 기준이 올바르지 않습니다.", "INVALID_WIN_RULE");
      }
      if (options.length < 2) throw badRequest("문항마다 선택지가 둘 이상 있어야 합니다.", "INVALID_CONTEST");
      const numbers = options.map((o) => o.number).filter((n) => n !== undefined);
      if (new Set(numbers).size !== numbers.length) throw badRequest("한 문항 안에서 기호가 겹칩니다.", "INVALID_CONTEST");
      if (c.type === "RANKED" && c.winRule !== undefined) throw badRequest("순위 선택 문항의 당선 기준은 순위 설정(ranked)으로 정합니다.", "INVALID_WIN_RULE");
      if (c.type !== "RANKED" && c.ranked !== undefined) throw badRequest("순위 설정은 순위 선택 문항에만 둘 수 있습니다.", "INVALID_CONTEST");
      const ranked = c.type === "RANKED" ? rankedSettings(c.ranked, options.map((o) => o.label)) : undefined;
      return {
        title: c.title,
        type: c.type,
        order,
        winRule: (c.winRule ?? undefined) as Prisma.InputJsonObject | undefined,
        ranked: ranked as Prisma.InputJsonObject | undefined,
        options: {
          create: options.map((o, i) => ({
            order: i, number: o.number ?? null, label: o.label,
            detail: checkOptionDetail(o.detail, o.label) as Prisma.InputJsonObject | undefined,
          })),
        },
      };
    });
    checkBallotSize(rows.map((r) => contestJson({ title: r.title, type: r.type, ranked: r.ranked, options: r.options.create })));
    return rows;
  }

  /** 명단 버전이 이 조직의 것이고, 사용자가 그 명단을 선거 대상으로 지정할 권한(group.use)이 있는지 */
  private async checkGroupVersion(userId: string, orgId: string, groupVersionId: string) {
    const v = await this.prisma.groupVersion.findUnique({ where: { id: groupVersionId }, include: { group: true } });
    if (!v || v.group.orgId !== orgId) throw notFound("명단 버전을 찾을 수 없습니다.");
    await this.rbac.require(userId, "group.use", { type: "GROUP", id: v.groupId });
  }

  /** 규칙 가운데 서버가 읽는 값의 모양을 검사한다. 마일스톤은 낮은 것부터 정리해 저장한다. */
  private rulesOf(rules: Record<string, unknown>): Prisma.InputJsonObject {
    if (!("milestones" in rules)) return rules as Prisma.InputJsonObject;
    try {
      return { ...rules, milestones: parseMilestones(rules.milestones) } as Prisma.InputJsonObject;
    } catch (err) {
      throw badRequest((err as Error).message, "INVALID_MILESTONES");
    }
  }

  /**
   * 키 방식 설정을 검사한다. 문턱 방식은 비밀투표에서만 고를 수 있고, 개표에 필요한 위원 수 t 는 2 이상이어야 한다
   * (1 이면 위원 누구든 혼자 표를 열 수 있다). t 가 위원 수를 넘지 않는지는 위원 명단과 함께 보아야 하므로 절차를 시작할 때와 확정할 때 확인한다.
   */
  private keyModeOf(ballotType: string, mode: string, threshold: number | null): { keyMode: "ALL" | "THRESHOLD"; keyThreshold: number | null } {
    if (mode !== "THRESHOLD") return { keyMode: "ALL", keyThreshold: null };
    if (ballotType !== "SECRET") throw badRequest("기명투표에는 개표 위원이 없어 키 방식을 고를 수 없습니다.", "KEY_MODE_NOT_APPLICABLE");
    if (threshold === null || !Number.isInteger(threshold) || threshold < MIN_THRESHOLD || threshold > MAX_TRUSTEES) {
      throw badRequest(`개표에 필요한 위원 수는 ${MIN_THRESHOLD}명 이상이어야 합니다. 한 명이면 위원 누구든 혼자 표를 열 수 있습니다.`, "INVALID_THRESHOLD");
    }
    return { keyMode: "THRESHOLD", keyThreshold: threshold };
  }

  async create(user: RequestUser, orgRef: string, body: CreateElectionRequest) {
    const org = await this.rbac.findOrg(orgRef);
    const data = await this.draftOf(user, org.id, body);
    return this.prisma.$transaction((tx) => this.insertDraft(tx, user, org.id, data)).catch(rosterGone);
  }

  /**
   * 단체 없이 만들기: 만든 사람의 개인 공간에 담는다. 명부는 단체가 관리하므로 명부 없는 선거만 된다.
   * 개인 공간과 선거는 한 트랜잭션에서 생긴다. 초안이 잘못됐으면 개인 공간도 생기지 않는다.
   */
  async createPersonal(user: RequestUser, body: CreateElectionRequest) {
    if (body.electorateMode !== "OPEN") throw personalOpenOnly();
    const data = await this.draftOf(user, null, body);
    return this.prisma.$transaction(async (tx) => this.insertDraft(tx, user, await this.personalOrg(tx, user), data));
  }

  /**
   * 내 개인 공간을 찾고, 없으면 만든다. 같은 사람의 요청은 단체 만들기와 같은 잠금으로 한 줄로 세워 둘이 생기지 않게 한다.
   * 개인 공간에서는 그 사람이 단체 관리자와 같은 권한을 갖는다. 본인의 투표이므로 시스템 관리자에게도 준다(단체를 만들 때는 주지 않는다).
   */
  private async personalOrg(tx: Tx, user: RequestUser): Promise<string> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORG_LOCK_KEY}::int, hashtext(${user.id}))`;
    let org = await tx.organization.findUnique({ where: { personalOwnerId: user.id }, select: { id: true } });
    if (!org) {
      org = await tx.organization.create({
        data: { slug: `personal-${randomBytes(8).toString("hex")}`, name: "개인 공간", createdById: user.id, personal: true, personalOwnerId: user.id },
        select: { id: true },
      });
      await this.audit.append({ actorId: user.id, action: "personal.create", resourceType: "ORGANIZATION", resourceId: org.id }, tx);
    }
    const scope = { userId: user.id, role: "ORG_ADMIN" as const, resourceType: "ORGANIZATION" as const, resourceId: org.id };
    const has = await tx.grant.findFirst({
      where: { ...scope, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: this.clock.now() } }] }, select: { id: true },
    });
    if (!has) {
      const grant = await tx.grant.create({ data: { ...scope, note: "personal.create", grantedById: user.id } });
      await this.audit.append({
        actorId: user.id, action: "grant.create", resourceType: "ORGANIZATION", resourceId: org.id,
        detail: { grantId: grant.id, userId: user.id, role: grant.role, permission: null, expiresAt: null, reason: "personal.create" },
      }, tx);
    }
    return org.id;
  }

  /** 초안 본문을 검사해 저장할 값으로 바꾼다. orgId 는 명단이 그 단체의 것인지 볼 때 쓴다(개인 공간에는 명단이 없어 null). */
  private async draftOf(user: RequestUser, orgId: string | null, body: CreateElectionRequest) {
    const rules = this.rulesOf(body.rules as Record<string, unknown>);
    const opensAt = new Date(body.opensAt);
    const closesAt = new Date(body.closesAt);
    this.checkWindow(opensAt, closesAt);
    const approvalRules = this.approvalRulesOf(body.approvalRules);
    // 명부 없는 선거(로그인한 모든 사용자)는 명단을 붙이지 않는다. 분모는 관리자가 적는 전체 학생 수다.
    const openMode = body.electorateMode === "OPEN";
    const groupVersionId = openMode ? null : body.groupVersionId ?? null;
    if (!openMode) {
      if (orgId === null) throw personalOpenOnly();
      if (!groupVersionId) throw badRequest("선거인 명부로 쓸 명단을 골라 주세요.", "VALIDATION_FAILED");
      await this.checkGroupVersion(user.id, orgId, groupVersionId);
    }
    const contests = this.contestRows(body.contests);
    const key = this.keyModeOf(body.ballotType, body.keyMode ?? "ALL", body.keyThreshold ?? null);
    return {
      title: body.title, opensAt, closesAt, rules, ...key,
      groupVersionId, categoryFilter: openMode ? null : body.categoryFilter || null,
      electorateMode: openMode ? "OPEN" : "ROSTER",
      electorateTotal: body.electorateTotal ?? null, electorateNote: body.electorateNote?.trim() || null,
      turnoutVisibility: body.turnoutVisibility, turnoutRefreshMin: body.turnoutRefreshMin, ballotType: body.ballotType,
      visibility: body.visibility ?? "PUBLIC",
      ...(approvalRules ? { approvalRules } : {}),
      createdById: user.id, contests: { create: contests },
    } satisfies Omit<Prisma.ElectionUncheckedCreateInput, "orgId">;
  }

  private async insertDraft(tx: Tx, user: RequestUser, orgId: string, data: Omit<Prisma.ElectionUncheckedCreateInput, "orgId">) {
    const e = await tx.election.create({ data: { ...data, orgId } });
    await this.audit.append({ actorId: user.id, action: "election.create", resourceType: "ELECTION", resourceId: e.id, detail: { orgId } }, tx);
    return { id: e.id, status: e.status as string };
  }

  async patch(user: RequestUser, id: string, body: PatchElectionRequest) {
    const approvalRules = this.approvalRulesOf(body.approvalRules);
    const rules = body.rules ? this.rulesOf(body.rules as Record<string, unknown>) : undefined;
    const contests = body.contests ? this.contestRows(body.contests) : null;
    const current = await this.prisma.election.findUnique({ where: { id }, select: { orgId: true, org: { select: { personal: true } } } });
    if (!current) throw notFound("선거를 찾을 수 없습니다.");
    if (current.org.personal && body.electorateMode === "ROSTER") throw personalOpenOnly();
    if (body.groupVersionId && body.electorateMode !== "OPEN") await this.checkGroupVersion(user.id, current.orgId, body.groupVersionId);
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw notDraft();
      const opensAt = body.opensAt ? new Date(body.opensAt) : e.opensAt;
      const closesAt = body.closesAt ? new Date(body.closesAt) : e.closesAt;
      this.checkWindow(opensAt, closesAt);
      // 명부 없는 선거로 바꾸면 지정한 명단을 떼고 미리 떠 둔 명부도 버린다
      const openMode = (body.electorateMode ?? e.electorateMode) === "OPEN";
      // 명단이나 분류 조건을 바꾸면 미리 떠 둔 명부는 버린다. 확정할 때 새 명단에서 다시 뜬다.
      const categoryFilter = body.categoryFilter === undefined ? e.categoryFilter : body.categoryFilter || null;
      const dropSnapshot = e.electorateTakenAt !== null
        && (openMode || (body.groupVersionId ?? e.groupVersionId) !== e.groupVersionId || categoryFilter !== e.categoryFilter);
      if (dropSnapshot) await tx.electorateEntry.deleteMany({ where: { electionId: id } });
      if (contests) {
        await tx.option.deleteMany({ where: { contest: { electionId: id } } });
        await tx.contest.deleteMany({ where: { electionId: id } });
      }
      // 키 방식: 보내지 않은 값은 그대로 둔다. 방식이나 t 가 바뀌면 위원이 낸 키와 진행하던 키 절차는 쓸 수 없으므로 버리고 새로 시작한다.
      const ballotType = body.ballotType ?? e.ballotType;
      const key = body.keyMode === undefined && body.keyThreshold === undefined && body.ballotType === undefined
        ? { keyMode: e.keyMode, keyThreshold: e.keyThreshold }
        : this.keyModeOf(ballotType, body.keyMode ?? e.keyMode, (body.keyMode ?? e.keyMode) === "THRESHOLD" ? (body.keyThreshold ?? e.keyThreshold) : null);
      const keyChanged = key.keyMode !== e.keyMode || key.keyThreshold !== e.keyThreshold;
      await tx.election.update({
        where: { id },
        data: {
          title: body.title, opensAt, closesAt, ...(keyChanged ? key : {}),
          rules,
          groupVersionId: openMode ? null : body.groupVersionId,
          categoryFilter: openMode ? null : body.categoryFilter === undefined ? undefined : body.categoryFilter || null,
          electorateMode: body.electorateMode,
          electorateTotal: body.electorateTotal,
          electorateNote: body.electorateNote === undefined ? undefined : body.electorateNote?.trim() || null,
          turnoutVisibility: body.turnoutVisibility, turnoutRefreshMin: body.turnoutRefreshMin,
          visibility: body.visibility,
          ballotType: body.ballotType, approvalRules,
          ...(dropSnapshot ? { electorateTakenAt: null } : {}),
          ...(contests ? { contests: { create: contests } } : {}),
        },
      });
      await this.audit.append({
        actorId: user.id, action: "election.edit", resourceType: "ELECTION", resourceId: id,
        detail: {
          fields: Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined).sort(),
          ...(dropSnapshot ? { electorateSnapshotDropped: true } : {}),
          // 확정에 필요한 승인 수를 낮추고 혼자 확정하는 일을 알아볼 수 있게 앞뒤 값을 남긴다
          ...(approvalRules && approvalsBeyondProposer(approvalRules, "FREEZE") !== approvalsBeyondProposer(e.approvalRules, "FREEZE")
            ? { freezeApprovals: { from: approvalsBeyondProposer(e.approvalRules, "FREEZE"), to: approvalsBeyondProposer(approvalRules, "FREEZE") } } : {}),
          ...(body.visibility !== undefined && body.visibility !== e.visibility ? { visibility: { from: e.visibility, to: body.visibility } } : {}),
        },
      }, tx);
      await expireFreezeRequest(tx, this.audit, id);
      if (keyChanged) {
        // 방식이 바뀌면 맡겨 둔 키도 다른 종류의 것이라 쓸 수 없다. t 만 바뀐 문턱 방식에서는 위원의 비밀을 그대로 쓴다.
        if (key.keyMode !== e.keyMode) await tx.trusteeKeyEscrow.deleteMany({ where: { electionId: id } });
        await this.keygen.restart(tx, { id, ballotType, ...key }, user.id, key.keyMode !== e.keyMode ? "KEY_MODE_CHANGED" : "THRESHOLD_CHANGED");
      }
      return { id, status: "DRAFT" };
    }).catch(rosterGone);
  }

  /**
   * 공개 범위를 바꾼다. 초안뿐 아니라 확정한 뒤에도 되고, 바꿀 때마다 앞뒤 값이 감사 기록에 남는다.
   * 결과를 공표했거나 선거가 끝난 뒤(공표, 미개표 종결, 취소, 무효)에는 넓히는 것만 된다: 이미 공고한 것을 거둘 수는 없다.
   * 범위를 좁혀도 그 전에 주소나 공개 기록을 받아 둔 사람에게서 되찾을 수는 없다.
   */
  async setVisibility(user: RequestUser, id: string, to: ElectionVisibility) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.visibility === to) return { id, visibility: to, changed: false };
      if (VISIBILITY_SETTLED.includes(e.status) && VISIBILITY_WIDTH[to] < VISIBILITY_WIDTH[e.visibility]) {
        throw conflict("VISIBILITY_NARROW_AFTER_END", "결과를 공표했거나 끝난 선거의 공개 범위는 넓힐 수만 있습니다.");
      }
      await tx.election.update({ where: { id }, data: { visibility: to } });
      await this.audit.append({
        actorId: user.id, action: "election.visibility", resourceType: "ELECTION", resourceId: id,
        detail: { from: e.visibility, to, status: effectiveStatus(e, this.clock.now()) },
      }, tx);
      return { id, visibility: to, changed: true };
    });
  }

  /** 개표 위원 지정. 순서가 위원 번호가 된다. 다시 지정하면 이미 낸 공개키는 지워진다(번호가 증명의 문맥에 들어가므로). */
  async setTrustees(user: RequestUser, id: string, userIds: string[]) {
    const found = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true } });
    if (found.length !== userIds.length) throw notFound("사용자를 찾을 수 없습니다. 한 번 이상 로그인한 사용자만 지정할 수 있습니다.");
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw notDraft();
      // 낸 공개키는 그 위원의 번호에 묶여 있다(증명의 문맥이 선거와 번호). 같은 사람이 같은 번호로 남으면 키를 그대로 두고,
      // 빠진 사람의 키는 지우고, 번호가 바뀐 사람은 다시 내야 한다. 선거의 암호화 키는 확정할 때 그때의 위원 키를 곱해 정하므로
      // 초안에서는 위원마다 따로 바꿔도 된다.
      const before = await tx.trustee.findMany({ where: { electionId: id } });
      const kept = before.filter((t) => userIds[t.index] === t.userId);
      const keptIds = new Set(kept.map((t) => t.userId));
      const resubmit = before.filter((t) => t.keySubmittedAt && !keptIds.has(t.userId) && userIds.includes(t.userId)).map((t) => t.userId);
      await tx.trustee.deleteMany({ where: { electionId: id, id: { notIn: kept.map((t) => t.id) } } });
      await tx.trustee.createMany({
        data: userIds.flatMap((userId, index) => (keptIds.has(userId) ? [] : [{ electionId: id, userId, index }])),
      });
      await this.audit.append({
        actorId: user.id, action: "election.trustees.set", resourceType: "ELECTION", resourceId: id,
        detail: { userIds, keysKept: kept.filter((t) => t.keySubmittedAt).length, keysDropped: before.filter((t) => t.keySubmittedAt && !keptIds.has(t.userId)).length },
      }, tx);
      if (kept.length !== before.length || userIds.length !== before.length) await expireFreezeRequest(tx, this.audit, id);
      // 문턱 방식: 위원 수와 번호가 키 절차의 기록에 묶여 있으므로, 명단이 조금이라도 바뀌면 새 이름으로 처음부터 다시 치른다.
      // 남은 위원도 통신 키부터 다시 낸다(보관소에 맡긴 비밀은 그대로 쓴다).
      if (e.keyMode === "THRESHOLD" && e.ballotType === "SECRET") {
        const same = before.length === userIds.length && kept.length === before.length;
        if (same && e.keygen !== null) return { id, status: "DRAFT", resubmit: [] };
        await this.keygen.restart(tx, e, user.id, "TRUSTEES_CHANGED");
        return { id, status: "DRAFT", resubmit: before.filter((t) => t.keySubmittedAt && userIds.includes(t.userId)).map((t) => t.userId) };
      }
      return { id, status: "DRAFT", resubmit };
    });
  }

  /**
   * 초안 파기. 확정하기 전의 초안만 지울 수 있고, 위원이 공개키를 냈든 안 냈든 상관없다.
   * 초안은 투표함에 등록된 적이 없고(등록은 확정할 때 한다) 선거인에게 보인 적도 없어서, 딸린 것을 모두 지운다:
   * 문항과 선택지, 위원과 낸 공개키, 미리 떠 둔 명부, 승인 요청, 이 선거에만 건 권한(회수). 감사 로그에는 수만 남긴다.
   */
  async remove(user: RequestUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw conflict("ELECTION_NOT_DRAFT", "확정한 선거는 파기할 수 없습니다. 취소나 무효 처리를 써 주세요.");
      // 확정한 적이 있으면 투표함에 등록됐을 수 있다. 초안에는 없어야 하는 값이다.
      if (e.frozenAt !== null) throw conflict("ELECTION_NOT_DRAFT", "확정한 적이 있는 선거는 파기할 수 없습니다.");
      const now = this.clock.now();
      const where = { electionId: id };
      const trustees = await tx.trustee.findMany({ where, select: { keySubmittedAt: true } });
      const approvals = await tx.approval.deleteMany({ where: { action: where } });
      const requests = await tx.eligibilityRequest.deleteMany({ where });
      const counts = {
        options: (await tx.option.deleteMany({ where: { contest: where } })).count,
        contests: (await tx.contest.deleteMany({ where })).count,
        trustees: trustees.length,
        trusteeKeys: trustees.filter((t) => t.keySubmittedAt).length,
        // 위원이 계정 보관함에 맡긴 비밀키 암호문. 위원 행을 지울 때 함께 지워진다(ON DELETE CASCADE)
        keyEscrows: await tx.trusteeKeyEscrow.count({ where }),
        electorateEntries: (await tx.electorateEntry.deleteMany({ where })).count,
        pendingActions: (await tx.pendingAction.deleteMany({ where })).count,
        approvals: approvals.count,
        eligibilityRequests: requests.count,
        revokedGrants: (await tx.grant.updateMany({ where: { resourceType: "ELECTION", resourceId: id, revokedAt: null }, data: { revokedAt: now } })).count,
      };
      await tx.trustee.deleteMany({ where });
      await tx.turnoutSnapshot.deleteMany({ where });
      await tx.extension.deleteMany({ where });
      await tx.objection.deleteMany({ where });
      await tx.issuerKey.deleteMany({ where });
      await tx.tallyProgress.deleteMany({ where });
      await tx.election.updateMany({ where: { parentElectionId: id }, data: { parentElectionId: null } });
      await tx.election.delete({ where: { id } });
      await this.audit.append({ actorId: user.id, action: "election.delete", resourceType: "ELECTION", resourceId: id, detail: { orgId: e.orgId, ...counts } }, tx);
      return { id, deleted: true, ...counts };
    }).catch((err: unknown) => {
      // 아직 모르는 기록이 이 초안에 걸려 있으면 지우지 않는다
      if (isForeignKeyViolation(err)) throw conflict("DRAFT_HAS_RECORDS", "이 초안에 딸린 기록이 남아 있어 파기할 수 없습니다.");
      throw err;
    });
  }

  /** 개표 위원 본인이 공개키와 "비밀키를 안다"는 증명을 낸다. 증명이 틀리면 받지 않는다. */
  async submitTrusteeKey(user: RequestUser, id: string, body: TrusteeKeyRequest) {
    const exists = await this.prisma.election.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw notFound("선거를 찾을 수 없습니다.");
    const mine = await this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } });
    if (!mine) {
      await this.audit.append({ actorId: user.id, action: "election.trustee.key.denied", resourceType: "ELECTION", resourceId: id, detail: { reason: "NOT_TRUSTEE" } });
      throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
    }
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw notDraft();
      if (e.keyMode === "THRESHOLD") throw conflict("KEY_MODE_THRESHOLD", "문턱 방식의 선거는 공개키를 따로 내지 않고 키 절차로 진행합니다.");
      const t = await tx.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } });
      if (!t) throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
      let ok: boolean;
      try {
        const c = BigInt("0x" + body.pok.c);
        const z = BigInt("0x" + body.pok.z);
        ok = c < ristretto.q && z < ristretto.q && S.verifyKey(trusteeCtx(id, t.index), ristretto.dec(Buffer.from(body.h, "hex")), { c, z });
      } catch {
        ok = false;
      }
      if (!ok) throw badRequest("공개키의 증명이 맞지 않습니다. 이 선거와 위원 번호로 만든 키인지 확인해 주세요.", "INVALID_KEY_PROOF");
      await tx.trustee.update({
        where: { id: t.id },
        data: { publicKey: body.h, keyProof: { c: body.pok.c, z: body.pok.z }, keySubmittedAt: this.clock.now() },
      });
      if (t.publicKey !== body.h) await expireFreezeRequest(tx, this.audit, id);
      // 다른 키로 맡겨 둔 보관분은 이제 쓸모가 없다
      await tx.trusteeKeyEscrow.deleteMany({ where: { trusteeId: t.id, publicKey: { not: body.h } } });
      await this.audit.append({ actorId: user.id, action: "election.trustee.key", resourceType: "ELECTION", resourceId: id, detail: { index: t.index, h: body.h } }, tx);
      return { id, status: "DRAFT" };
    });
  }

  // ── 확정 ──

  /**
   * 지금 확정할 수 있는지 보고, 확정에 쓸 재료를 모은다. 선거 행을 잠근 트랜잭션 안에서 부른다.
   * 다자 승인이 걸린 선거에서는 요청할 때 한 번, 마지막 승인으로 실행할 때 다시 한 번 본다.
   */
  async checkFreeze(tx: Tx, e: Election, now: Date) {
    const id = e.id;
    if (e.status !== "DRAFT") throw conflict("ELECTION_NOT_DRAFT", "이미 확정된 선거입니다.");
    if (e.closesAt <= now) throw unprocessable("ELECTION_WINDOW_PAST", "종료 시각이 이미 지났습니다.");

    const contests = await tx.contest.findMany({ where: { electionId: id }, orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } });
    if (contests.length === 0) throw unprocessable("NO_CONTESTS", "문항이 없습니다.");

    // 기명투표는 표를 암호화하지 않으므로 개표 위원도, 발급 키도, 투표함도 쓰지 않는다.
    const open = e.ballotType === "OPEN";
    // 순위 선택은 암호화한 표의 조합으로만 센다. 기명투표와 함께 쓸 수 없다.
    if (open && contests.some((c) => c.type === "RANKED")) throw unprocessable("NOT_SUPPORTED", "기명투표에서는 순위 선택 문항을 쓸 수 없습니다. 문항 유형이나 투표 방식을 바꿔 주세요.");
    const trustees = open ? [] : await tx.trustee.findMany({ where: { electionId: id }, orderBy: { index: "asc" } });
    const threshold = !open && e.keyMode === "THRESHOLD";
    const keygen = threshold ? keygenOf(e) : null;
    if (!open) {
      if (trustees.length === 0) throw unprocessable("NO_TRUSTEES", "개표 위원을 지정해 주세요.");
      if (threshold) {
        // 문턱 방식: 위원 전원이 키 절차의 세 단계를 마쳐야 선거 공개키가 정해진다. 불만이 올라온 절차는 무효다.
        const t = e.keyThreshold ?? 0;
        if (t < MIN_THRESHOLD || t > trustees.length) {
          throw unprocessable("INVALID_THRESHOLD", `개표에 필요한 위원 수(${t}명)는 ${MIN_THRESHOLD}명 이상이고 개표 위원 수(${trustees.length}명)를 넘을 수 없습니다.`);
        }
        const stage = keygen && keygen.t === t && keygen.n === trustees.length ? keygenStatus(id, keygen).stage : null;
        if (stage === "aborted") throw conflict("KEYGEN_ABORTED", "키 절차가 불만 제기로 무효가 되었습니다. 키 절차를 다시 시작해 주세요.");
        if (stage !== "complete") throw conflict("KEYGEN_INCOMPLETE", "개표 위원 전원이 키 절차를 마쳐야 확정할 수 있습니다.");
      } else {
        // 전원 방식에도 아래 한도를 둔다: 위원이 한 명이면 그 사람이 선거 개인키를 혼자 갖는다
        if (trustees.length < MIN_TRUSTEES) {
          throw unprocessable("TOO_FEW_TRUSTEES", `개표 위원은 ${MIN_TRUSTEES}명 이상이어야 합니다. 한 명이면 그 위원 혼자 모든 표를 열 수 있습니다.`);
        }
        if (trustees.some((t) => !t.publicKey || !t.keyProof)) throw conflict("TRUSTEE_KEYS_MISSING", "개표 위원 전원이 공개키를 내야 확정할 수 있습니다.");
      }
      // 직무 분리: 선거를 관리하거나 참여 현황을 볼 수 있는 위원들만으로는 표를 열 수 없어야 한다.
      // 전원 방식은 위원 전원이, 문턱 방식은 t 명이 모여야 열리므로, 그런 위원은 그 수보다 적어야 한다.
      const needed = threshold ? e.keyThreshold! : trustees.length;
      const perms = await Promise.all(trustees.map((t) => this.rbac.permissionsOn(t.userId, { type: "ELECTION", id })));
      const managing = perms.filter((p) => TRUSTEE_CONFLICT_PERMISSIONS.some((x) => p.has(x))).length;
      if (managing >= needed) {
        throw unprocessable("TRUSTEES_NOT_INDEPENDENT", "선거를 관리하거나 참여 현황을 볼 수 있는 사람들만으로 표를 열 수 있습니다. 이 선거에 관리 권한이 없는 개표 위원을 더 지정해 주세요.");
      }
    }

    // 초안에서 명부를 미리 떠서 고쳐 두었으면 그 명부를 그대로 굳힌다. 아니면 지금 명단에서 뜬다.
    // 명부 없는 선거: 명부를 뜨지 않는다. 관리자가 적은 전체 학생 수와 그 출처를 굳히고, 참여 기록은 투표권을 줄 때 생긴다.
    const openMode = e.electorateMode === "OPEN";
    const openNote = e.electorateNote?.trim() ?? "";
    if (openMode && (!e.electorateTotal || e.electorateTotal < 1 || !openNote)) {
      throw unprocessable("ELECTORATE_TOTAL_REQUIRED", "전체 학생 수와 그 수의 출처를 적어 주세요.");
    }
    const taken = !openMode && e.electorateTakenAt !== null;
    if (!openMode && !taken && !e.groupVersionId) throw unprocessable("NO_ROSTER", "선거인 명부로 쓸 명단을 지정해 주세요.");
    const members = openMode
      ? []
      : taken
        ? await tx.electorateEntry.findMany({ where: { electionId: id } })
        : await tx.groupMember.findMany({ where: { versionId: e.groupVersionId!, ...(e.categoryFilter ? { category: e.categoryFilter } : {}) } });
    if (!openMode && members.length === 0) throw unprocessable("EMPTY_ELECTORATE", "선거인이 한 명도 없습니다.");
    const size = openMode ? e.electorateTotal! : members.length;
    if (size < SMALL_ELECTORATE && e.turnoutVisibility !== "NONE" && e.turnoutRefreshMin === 0) {
      throw unprocessable("TURNOUT_REALTIME_TOO_SMALL", `선거인이 ${SMALL_ELECTORATE}명 미만이면 투표율을 실시간으로 공개할 수 없습니다.`);
    }
    return { contests, open, trustees, threshold, keygen, openMode, openNote, taken, members, size };
  }

  /**
   * 확정: 위원 전원의 키 확인 → 명부 스냅숏 → 발급 키 생성(비밀키는 암호화해 보관) → 투표함에 등록.
   * 선거 행을 잠근 트랜잭션 안에서 부른다(LifecycleService 의 FREEZE). 한 트랜잭션이므로 투표함 등록이 실패하면 전부 취소된다.
   * by 는 다자 승인을 거쳤을 때 감사 로그에 덧붙이는 요청 id 와 승인한 사람들이다.
   */
  async freezeLocked(tx: Tx, e: Election, now: Date, actorId: string, by: Record<string, unknown>): Promise<void> {
    const id = e.id;
    const { contests, open, trustees, threshold, keygen, openMode, openNote, taken, members, size } = await this.checkFreeze(tx, e, now);
    const hashOf = () => (openMode ? openRosterHash(size, openNote) : contentHash(members));
    const frozenMode = openMode ? { electorateMode: "OPEN", electorateTotal: size } : {};
    const rules = e.rules as Rules;
    const rosterRows = members.map((m) => ({ electionId: id, studentId: m.studentId, name: m.name, email: m.email, category: m.category, source: m.source }));
    if (open) {
      if (!taken && !openMode) await tx.electorateEntry.createMany({ data: rosterRows });
      const rosterHash = hashOf();
      await tx.election.update({ where: { id }, data: { status: "FROZEN", frozenAt: now, rosterHash, electorateTakenAt: openMode ? null : e.electorateTakenAt ?? now, ...(openMode ? { electorateNote: openNote } : {}) } });
      await this.audit.append({
        actorId, action: "election.freeze", resourceType: "ELECTION", resourceId: id,
        detail: { electorate: size, ...frozenMode, rosterHash, groupVersionId: e.groupVersionId, ballotType: "OPEN", approvalRules: e.approvalRules as Prisma.InputJsonObject, ...by },
      }, tx);
      return;
    }
    const sk = await blindToken.generateIssuerKey(2048);
    const election: ElectionJson = {
      id,
      title: e.title,
      contests: contests.map(contestJson),
      issuerKey: { n: sk.n.toString(16), e: sk.e.toString(16) },
      ...(keygen ? { keygen } : { trustees: trustees.map((t) => ({ h: t.publicKey!, pok: t.keyProof as { c: string; z: string } })) }),
      allowRevote: rules.revote === true,
    };
    checkBallotSize(election.contests);
    let h: string;
    try {
      h = Buffer.from(ristretto.enc(electionKey(election).h)).toString("hex");
    } catch {
      throw unprocessable("INVALID_TRUSTEE_KEY", threshold ? "키 절차의 기록을 확인하지 못했습니다." : "개표 위원의 공개키 증명을 확인하지 못했습니다.");
    }

    if (!taken && !openMode) await tx.electorateEntry.createMany({ data: rosterRows });
    const rosterHash = hashOf();
    await tx.issuerKey.create({ data: { electionId: id, enc: sealIssuerSecret(this.config.issuerKek, id, sk.d) } });
    await tx.election.update({
      where: { id },
      data: {
        status: "FROZEN", frozenAt: now, rosterHash, electorateTakenAt: openMode ? null : e.electorateTakenAt ?? now,
        ...(openMode ? { electorateNote: openNote } : {}),
        issuerPublicKey: election.issuerKey.n, encryptionPublicKey: h,
        electionJson: election as unknown as Prisma.InputJsonObject,
      },
    });
    // 투표함 호출을 감사 로그보다 먼저 둔다: 감사 로그의 잠금을 쥔 채로 바깥 호출을 기다리지 않기 위해서다.
    // 개표 기준이 있으면 투표함은 기준 충족을 확인받기 전까지 복호화 제출을 받지 않는다 (DESIGN 8.3: 미달이면 표를 열지 않는다)
    const holdDecryptions = quorumOf(rules, size, 0).quorumPct !== null;
    await this.box.registerElection(id, { election, opensAt: e.opensAt.toISOString(), closesAt: e.closesAt.toISOString(), ...(holdDecryptions ? { holdDecryptions } : {}) });
    await this.audit.append({
      actorId, action: "election.freeze", resourceType: "ELECTION", resourceId: id,
      detail: {
        electorate: size, ...frozenMode, rosterHash, groupVersionId: e.groupVersionId, issuerKeyN: election.issuerKey.n, encryptionKey: h,
        ...(keygen ? { keyMode: "THRESHOLD", threshold: keygen.t, trustees: keygen.n, ceremony: keygen.ceremony } : {}),
        approvalRules: e.approvalRules as Prisma.InputJsonObject, ...by,
      },
    }, tx);
  }

  // ── 조회 ──

  private entryOf(user: RequestUser, electionId: string) {
    if (!user.studentId) return null;
    return this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId: user.studentId } } });
  }

  /** 내가 선거인이거나, 개표 위원이거나, 관리 권한이 있는 선거 */
  async list(user: RequestUser): Promise<ElectionListItem[]> {
    const now = this.clock.now();
    const or: Prisma.ElectionWhereInput[] = [{ trustees: { some: { userId: user.id } } }];
    if (user.studentId) or.push({ electorate: { some: { studentId: user.studentId, ineligibleAt: null } } });
    // 관리 권한이 걸린 범위. canManage 는 이 범위에 드는지로 정한다.
    let managesAll = false;
    const managed = { orgs: new Set<string>(), events: new Set<string>(), elections: new Set<string>() };
    for (const g of await this.rbac.activeGrants(user.id)) {
      if (!ELECTION_MANAGE_PERMISSIONS.some((p) => grantAllows(g, p))) continue;
      if (g.resourceType === "SYSTEM") managesAll = true;
      else if (g.resourceType === "ORGANIZATION" && g.resourceId) managed.orgs.add(g.resourceId);
      else if (g.resourceType === "ELECTION_EVENT" && g.resourceId) managed.events.add(g.resourceId);
      else if (g.resourceType === "ELECTION" && g.resourceId) managed.elections.add(g.resourceId);
    }
    // 명부 없는 선거는 로그인한 사람 모두가 참여한다. 누구나 단체를 만들 수 있으므로, 확인된 단체의 선거만 목록에 저절로 나온다.
    // 확인되지 않은 단체의 선거와 개인이 만든 투표는 주소로 들어가면 참여할 수 있고, 한 번 참여하면 위의 조건으로 목록에 나온다.
    if (user.studentId) or.push({ electorateMode: "OPEN", status: { not: "DRAFT" }, org: { verifiedAt: { not: null } } });
    if (managesAll) or.push({});
    if (managed.orgs.size) or.push({ orgId: { in: [...managed.orgs] } });
    if (managed.events.size) or.push({ eventId: { in: [...managed.events] } });
    if (managed.elections.size) or.push({ id: { in: [...managed.elections] } });
    const elections = await this.prisma.election.findMany({
      where: { OR: or },
      orderBy: { opensAt: "desc" },
      include: {
        electorate: { where: { studentId: user.studentId ?? "", ineligibleAt: null }, select: { tokenIssuedAt: true } },
        trustees: { where: { userId: user.id }, select: { id: true } },
        org: ORG_SELECT,
      },
    });
    return elections.map((e) => ({
      id: e.id, title: e.title, status: effectiveStatus(e, now), opensAt: e.opensAt, closesAt: e.closesAt, ballotType: e.ballotType,
      org: orgOf(e.org),
      eligible: e.electorate.length > 0 || (e.electorateMode === "OPEN" && e.status !== "DRAFT" && !!user.studentId),
      electorateMode: e.electorateMode, tokenIssuedAt: e.electorate[0]?.tokenIssuedAt ?? null,
      trustee: e.trustees.length > 0,
      canManage: managesAll || managed.orgs.has(e.orgId) || (!!e.eventId && managed.events.has(e.eventId)) || managed.elections.has(e.id),
    }));
  }

  async detail(user: RequestUser, id: string): Promise<ElectionDetail> {
    const e = await this.prisma.election.findUnique({
      where: { id },
      include: {
        contests: { orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } },
        org: ORG_SELECT,
        extensions: { orderBy: { round: "asc" } },
      },
    });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const [entry, trustee, perms] = await Promise.all([
      this.entryOf(user, id),
      this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } }),
      this.rbac.permissionsOn(user.id, { type: "ELECTION", id }),
    ]);
    const openMode = e.electorateMode === "OPEN" && e.status !== "DRAFT";
    const eligible = openMode ? !!user.studentId && !entry?.ineligibleAt : !!entry && !entry.ineligibleAt;
    const canManage = ELECTION_MANAGE_PERMISSIONS.some((p) => perms.has(p)) || perms.has("audit.view");
    if (!eligible && !trustee && !canManage) {
      await this.audit.append({ actorId: user.id, action: "election.view.denied", resourceType: "ELECTION", resourceId: id });
      throw forbidden("이 선거의 선거인 명부에 없습니다.", "NOT_ELIGIBLE");
    }
    const [key, closing, trustees] = await Promise.all([this.keyInfo(e), this.closingOf(e), this.trusteeKeys(e, true)]);
    const frozen = electionJsonOf(e);
    return {
      id: e.id, title: e.title, election: frozen, status: effectiveStatus(e, this.clock.now()),
      keyMode: key.keyMode, publicKey: key.publicKey, closing,
      electionFingerprint: frozen ? electionFingerprint(frozen) : null, trustees,
      org: orgOf(e.org),
      // 선택지의 순서는 ElectionJson.contests[].options 와 같다. 참고 자료는 여기에만 있고 선거 정의에는 들어가지 않는다.
      contests: e.contests.map((c) => ({
        title: c.title, type: c.type, ...(c.type === "RANKED" ? { ranked: c.ranked } : {}),
        options: c.options.map((o) => ({ label: o.label, number: o.number, materials: materialsOf(o.detail) })),
      })),
      opensAt: e.opensAt, closesAt: e.closesAt, boxUrl: this.config.boxPublicUrl, rules: e.rules,
      turnoutVisibility: e.turnoutVisibility, turnoutRefreshMin: e.turnoutRefreshMin, visibility: e.visibility,
      ballotType: e.ballotType, electorateMode: e.electorateMode,
      electorateTotal: e.electorateMode === "OPEN" ? e.electorateTotal : null, electorateNote: e.electorateMode === "OPEN" ? e.electorateNote : null,
      extensions: e.extensions.map(extensionDto), endedAt: e.endedAt, endedReason: e.endedReason, forcedTally: forcedTallyOf(e),
      me: {
        eligible, tokenIssuedAt: entry?.tokenIssuedAt ?? null,
        trustee: trustee ? { index: trustee.index, keySubmitted: !!trustee.keySubmittedAt, ...(key.escrowKeyId(trustee) ? { escrowKeyId: key.escrowKeyId(trustee)! } : {}) } : null,
        permissions: [...perms].sort(),
      },
    };
  }

  /**
   * 키 방식과 선거 공개키. 누구에게나 같은 값이다(권한과 무관한 공개 정보).
   * 기명투표에는 개표 위원이 없어 keyMode 가 null 이다. 공개키는 전원 방식에서는 확정한 뒤에, 문턱 방식에서는 키 절차가 끝난 뒤에 정해진다.
   */
  private async keyInfo(e: Election) {
    if (e.ballotType !== "SECRET") return { keyMode: null, publicKey: null, required: null, keygen: null, escrowKeyId: () => null };
    const frozen = electionJsonOf(e);
    const n = frozen ? keyMode(frozen).n : await this.prisma.trustee.count({ where: { electionId: e.id } });
    const threshold = e.keyMode === "THRESHOLD";
    const kg = threshold ? keygenOf(e) : null;
    const st = kg ? keygenStatus(e.id, kg) : null;
    const keygen = kg && st ? {
      ceremony: kg.ceremony, stage: st.stage, waiting: st.waiting, verdicts: st.verdicts, startedAt: e.keygenStartedAt,
      submitted: { keys: kg.keys.map((r) => r !== null), deals: kg.deals.map((r) => r !== null), confirms: kg.confirms.map((r) => r !== null) },
    } : null;
    const info: KeyModeDto = { mode: e.keyMode, threshold: threshold ? e.keyThreshold : null, trustees: n };
    return {
      keyMode: info,
      publicKey: e.encryptionPublicKey ?? (kg && st?.stage === "complete" ? keygenPublicKey(e.id, kg) : null),
      required: threshold ? e.keyThreshold : n,
      keygen,
      // 문턱 방식에서 위원이 맡겨 둔 비밀을 찾는 식별값 (전원 방식에서는 ElectionJson.trustees 의 공개키가 그 구실을 한다)
      escrowKeyId: (t: { publicKey: string | null }) => (threshold ? t.publicKey : null),
    };
  }

  /**
   * 마감 공고: 투표가 끝난 뒤의 게시판 기록 수와 마지막 체인 해시, 그리고 이 서비스가 발급한 투표권 수.
   * 처음 물을 때 투표함에서 읽어 적어 두고, 그 뒤로는 적어 둔 값을 준다.
   * 개표 위원은 복호화하기 전에 받은 게시판이 이 값과 같은지 견준다 (PROTOCOL.md 10.2절). 이 값도 서버가 주는 값이므로,
   * 위원들은 화면에 보이는 값을 서로, 그리고 공고와 견줘야 한다.
   *
   * 투표함이 답한 값을 그대로 옮겨 적지 않는다. 이 서비스만 아는 것과 견줘서 어긋나면 적지 않는다(boardProblem):
   * 발급한 투표권 수보다 기록 수가 오차 한도를 넘게 모자라거나, 투표 중에 본 게시판과 이어지지 않을 때다.
   */
  async closingOf(e: Election): Promise<ClosingDto | null> {
    if (e.ballotType !== "SECRET" || e.frozenAt === null) return null;
    if (e.closingRecordedAt && e.closingHead !== null && e.closingEntries !== null) return closingDto(e);
    if (effectiveStatus(e, this.clock.now()) !== "CLOSED") return null;
    const head = await this.box.getHead(e.id).catch(() => null);
    // 투표함도 끝났다고 답한 뒤의 값만 적는다 (두 서비스의 시계가 조금 다를 수 있다)
    if (!head || (head.status !== "CLOSED" && head.status !== "TALLIED")) return null;
    return this.prisma.$transaction(async (tx) => {
      const cur = await this.lock(tx, e.id);
      if (cur.closingRecordedAt && cur.closingHead !== null && cur.closingEntries !== null) return closingDto(cur);
      const now = this.clock.now();
      // 그사이 연장됐으면 방금 읽은 값은 마감 상태가 아니다
      if (cur.closesAt.getTime() !== e.closesAt.getTime() || effectiveStatus(cur, now) !== "CLOSED") return null;
      const problem = await this.boardProblem(tx, cur, head);
      if (problem) {
        // 같은 이유를 볼 때마다 적지는 않는다
        const detail = { code: problem.code, entries: problem.entries, issued: problem.issued, allowed: problem.allowed, observedEntries: problem.observedEntries, head: head.chainHash };
        const last = await tx.auditLog.findFirst({ where: { action: "election.closing.refused", resourceId: e.id }, orderBy: { seq: "desc" }, select: { detail: true } });
        if (canonicalJson(last?.detail ?? null) !== canonicalJson(detail)) {
          await this.audit.append({ actorId: null, action: "election.closing.refused", resourceType: "ELECTION", resourceId: e.id, detail }, tx);
        }
        return null;
      }
      const { issued } = await turnoutCounts(tx, cur);
      await tx.election.update({ where: { id: e.id }, data: { closingEntries: head.count, closingHead: head.chainHash, closingRecordedAt: now, closingIssued: issued } });
      await this.scrubIssuanceOrder(tx, e.id);
      await this.audit.append({ actorId: null, action: "election.closing.record", resourceType: "ELECTION", resourceId: e.id, detail: { entries: head.count, head: head.chainHash, issued } }, tx);
      return { entries: head.count, head: head.chainHash, recordedAt: now, issued };
    }, TX_LONG);
  }

  /**
   * 투표함이 답한 게시판의 머리가 이 서비스가 아는 것과 어긋나는가. 어긋나지 않으면 null.
   * - BOARD_REWRITTEN: 앞서 본 것보다 기록이 줄었거나, 같은 기록 수인데 체인 해시가 다르다(게시판은 덧붙이기만 한다).
   * - BOARD_SHORT: 발급한 투표권 수보다 기록 수가 받아들이는 오차(rules.errorLimitPct)를 넘게 모자란다.
   *   재투표를 허용한 선거에서는 기록 수에 다시 낸 표가 들어 있어 이 비교가 느슨하다. 개표 때 유효한 표 수로 한 번 더 본다.
   */
  private async boardProblem(db: Tx | PrismaService, e: Election, head: BoxHead): Promise<ClosingBlockDto | null> {
    const [{ issued, electorate }, last] = await Promise.all([
      turnoutCounts(db, e),
      db.boardObservation.findFirst({ where: { electionId: e.id }, orderBy: { entries: "desc" } }),
    ]);
    const allowed = errorAllowance(e.rules as Rules, electorate);
    const out = { entries: head.count, issued, allowed, observedEntries: last?.entries ?? null };
    if (last && (head.count < last.entries || (head.count === last.entries && head.chainHash !== last.head))) return { code: "BOARD_REWRITTEN", ...out };
    if (issued - head.count > allowed) return { code: "BOARD_SHORT", ...out };
    return null;
  }

  /** 마감했는데 공고를 적지 못하고 있으면 그 이유. 공고가 있거나, 아직 투표 중이거나, 투표함을 읽지 못했으면 null. */
  async closingBlock(e: Election, known?: BoxHead | null): Promise<ClosingBlockDto | null> {
    if (e.ballotType !== "SECRET" || e.frozenAt === null || e.closingRecordedAt) return null;
    if (effectiveStatus(e, this.clock.now()) !== "CLOSED") return null;
    const head = known === undefined ? await this.box.getHead(e.id).catch(() => null) : known;
    if (!head || (head.status !== "CLOSED" && head.status !== "TALLIED")) return null;
    return this.boardProblem(this.prisma, e, head);
  }

  /**
   * 투표 중에 투표함에서 읽은 게시판의 머리를 적어 둔다(기록 수마다 처음 본 값 하나). 나중의 게시판이 이 값들을 지나가는지를
   * 마감 공고를 적을 때와 개표할 때 견준다. 관리 화면이 투표함을 읽을 때마다 불린다: 주기적으로 부르는 작업을 두면 더 촘촘해진다.
   * 마감한 뒤의 값은 여기에 적지 않는다: 그때의 기준은 마감 공고다.
   */
  async observeBoard(e: Election, head: BoxHead): Promise<void> {
    if (e.ballotType !== "SECRET" || e.frozenAt === null) return;
    if (head.status !== "OPEN") return;
    await this.prisma.boardObservation.createMany({
      data: [{ electionId: e.id, entries: head.count, head: head.chainHash, observedAt: this.clock.now() }], skipDuplicates: true,
    }).catch(() => undefined);
  }

  /**
   * 마감한 선거의 선거인 행을 학번순으로 한 번에 다시 쓴다. 발급 시각을 날짜까지만 적어도, 투표권을 줄 때마다 행을 고쳐 쓰기 때문에
   * PostgreSQL 이 행마다 가진 정보(고친 트랜잭션의 번호 xmin, 힙 안의 위치 ctid)와 같은 값끼리의 기본 정렬 순서에 발급 순서가 그대로 남는다.
   * 지우고 같은 내용을 학번순으로 한 문장에 넣으면 모든 행의 xmin 이 같아지고 위치도 발급 순서와 무관해진다(id 를 포함한 값은 그대로다).
   * 투표 중의 DB 와 그때 뜬 백업, WAL 에는 순서가 남는다: 이것은 마감 뒤에 남는 자료에서 순서를 지우는 조치다.
   * 선거인 행을 가리키는 외래 키는 없다. 선거 행을 잠근 트랜잭션 안에서 부른다(발급은 같은 행의 공유 잠금을 기다린다).
   */
  private async scrubIssuanceOrder(tx: Tx, electionId: string): Promise<void> {
    const rows = await tx.electorateEntry.findMany({ where: { electionId }, orderBy: { studentId: "asc" } });
    if (rows.length === 0) return;
    await tx.electorateEntry.deleteMany({ where: { electionId } });
    // 다시 받기(멱등 발급)에 쓰던 가린 값의 해시는 마감한 뒤에는 쓸 일이 없다
    await tx.electorateEntry.createMany({ data: rows.map((r) => ({ ...r, blindedHash: null })) });
  }

  /** 키 방식, 선거 공개키, 마감 공고. 공개 범위가 PUBLIC 이면 로그인 없이 볼 수 있다: 위원과 참관인이 서버가 사람마다 다른 값을 주지 않는지 견주는 값이다. */
  async closing(id: string): Promise<ClosingResponse> {
    const e = await this.prisma.election.findUnique({ where: { id } });
    // 초안은 공고한 적이 없다
    if (!e || e.frozenAt === null) throw notFound("선거를 찾을 수 없습니다.");
    const [key, trustees] = await Promise.all([this.keyInfo(e), this.trusteeKeys(e, false)]);
    const frozen = electionJsonOf(e);
    const closing = await this.closingOf(e);
    return {
      id, status: effectiveStatus(e, this.clock.now()), visibility: e.visibility, keyMode: key.keyMode, publicKey: key.publicKey, closing,
      closingBlocked: closing ? null : await this.closingBlock(e),
      electionFingerprint: frozen ? electionFingerprint(frozen) : null, trustees,
    };
  }

  /**
   * 누가 표를 열 수 있는가: 개표 위원의 번호와 키 지문. 이름은 로그인해서 이 선거를 볼 수 있는 사람(선거인·위원·관리자)에게만 준다.
   * 로그인 없이 볼 수 있는 마감 공고에는 번호와 지문만 싣는다. 기명투표에는 위원이 없어 빈 배열이다.
   * 지문의 대상은 위원이 낸 공개키다(전원 방식: 선거 정의의 trustees[i].h, 문턱 방식: 키 절차의 통신 키).
   */
  private async trusteeKeys(e: Election, withNames: boolean): Promise<TrusteeKeyDto[]> {
    if (e.ballotType !== "SECRET") return [];
    const rows = await this.prisma.trustee.findMany({ where: { electionId: e.id }, orderBy: { index: "asc" }, include: { user: { select: { name: true } } } });
    return rows.map((t) => ({
      index: t.index, ...(withNames ? { name: t.user.name } : {}),
      keyFingerprint: t.publicKey ? trusteeKeyFingerprint(t.publicKey) : null,
    }));
  }

  /** 진행 현황. 표 수와 복호화 제출 여부는 투표함에서 읽는다(읽지 못하면 표 수는 null, 제출 여부는 false). */
  async admin(id: string): Promise<ElectionAdminView> {
    const e = await this.prisma.election.findUnique({
      where: { id },
      include: {
        org: ORG_SELECT,
        contests: { orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } },
        trustees: { orderBy: { index: "asc" }, include: { user: { select: { name: true } } } },
        extensions: { orderBy: { round: "asc" } },
      },
    });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    // 초안이었다가 취소된 선거는 명부를 굳힌 적이 없다
    const frozen = e.frozenAt !== null;
    const secret = e.ballotType === "SECRET";
    const [turnout, head, openBallots, excluded] = await Promise.all([
      frozen ? turnoutCounts(this.prisma, e) : null,
      frozen && secret ? this.box.getHead(id).catch(() => null) : null,
      frozen && !secret ? this.prisma.openBallot.count({ where: { electionId: id } }) : null,
      frozen ? this.prisma.electorateEntry.count({ where: { electionId: id, ineligibleAt: { not: null } } }) : null,
    ]);
    const electorate = turnout?.electorate ?? null;
    const issued = turnout?.issued ?? null;
    const ballots = secret ? (head?.count ?? null) : openBallots;
    const decrypted = new Set(head?.decryptions.submitted ?? []);
    if (head) await this.observeBoard(e, head);
    const [key, closing] = await Promise.all([this.keyInfo(e), this.closingOf(e)]);
    return {
      keyMode: key.keyMode, publicKey: key.publicKey, keygen: key.keygen, decryptionsRequired: key.required, closing,
      closingBlocked: closing ? null : await this.closingBlock(e, head),
      id: e.id, orgId: e.orgId, org: orgOf(e.org), title: e.title, status: effectiveStatus(e, this.clock.now()), opensAt: e.opensAt, closesAt: e.closesAt,
      contests: e.contests.map((c) => ({
        title: c.title, type: c.type, winRule: c.winRule, ...(c.type === "RANKED" ? { ranked: c.ranked } : {}),
        options: c.options.map((o) => ({ label: o.label, number: o.number, detail: o.detail })),
      })),
      rules: e.rules, groupVersionId: e.groupVersionId, categoryFilter: e.categoryFilter,
      turnoutVisibility: e.turnoutVisibility, turnoutRefreshMin: e.turnoutRefreshMin, visibility: e.visibility, ballotType: e.ballotType,
      frozenAt: e.frozenAt, rosterHash: e.rosterHash, electorate, issued,
      electorateMode: e.electorateMode, electorateTotal: e.electorateTotal, electorateNote: e.electorateNote,
      invalid: turnout?.invalid ?? null, valid: turnout?.valid ?? null,
      ...(e.electorateEmpty ? { electorateEmpty: true } : {}),
      boxBallots: head?.count ?? null, ballots, boxStatus: head?.status ?? null,
      approvalRules: e.approvalRules, extensions: e.extensions.map(extensionDto), endedAt: e.endedAt, endedReason: e.endedReason,
      tallyReleasedAt: e.tallyReleasedAt, forcedTally: forcedTallyOf(e), excluded,
      ...(turnout ? quorumOf(e.rules as Rules, turnout.electorate, turnout.valid) : { quorumPct: quorumOf(e.rules as Rules, 0, 0).quorumPct, quorumMet: null }),
      trustees: e.trustees.map((t) => ({
        index: t.index, userId: t.userId, name: t.user.name,
        // 문턱 방식에서는 키 절차의 세 단계(통신 키·분배·확인)를 모두 마쳤는지다
        keySubmitted: key.keygen ? key.keygen.submitted.confirms[t.index] === true : !!t.keySubmittedAt,
        decryptionSubmitted: decrypted.has(t.index),
      })),
    };
  }
}
