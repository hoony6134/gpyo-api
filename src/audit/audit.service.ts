import { Injectable } from "@nestjs/common";
import type { AuditLog, Prisma } from "@prisma/client";
import { canonicalJson, sha256Hex } from "../common/canonical.js";
import { Clock } from "../common/clock.js";
import { PrismaService, type Tx } from "../common/prisma.service.js";

export type AuditEvent = {
  /** 행위자의 내부 사용자 id. 학번·이름은 적지 않는다. 시스템 동작이면 null */
  actorId?: string | null;
  /** 예: "election.freeze", "election.edit.denied" */
  action: string;
  resourceType: string;
  resourceId?: string | null;
  detail?: Prisma.InputJsonObject;
};

export type AuditVerification = {
  ok: boolean;
  count: number;
  headHash: string;
  brokenAtSeq: string | null;
  /** 고정점을 주었을 때만: 그 지점의 해시가 지금도 같은가 */
  anchor: "MATCH" | "MISMATCH" | "SHORTER" | null;
  dbRoleCanRewrite: boolean;
};

/** 체인의 시작값 */
export const AUDIT_GENESIS = sha256Hex("gpyo/audit");
const LOCK_KEY = 7_496_001; // pg_advisory_xact_lock 키: 덧붙이기를 한 줄로 세운다

type Hashed = Pick<AuditLog, "prevHash" | "at" | "actorId" | "action" | "resourceType" | "resourceId" | "detail">;

/** 한 행의 해시 = SHA-256(키를 정렬한 JSON). 앞 행의 해시가 들어 있어 중간을 고치면 뒤가 전부 어긋난다. */
export function auditHash(r: Hashed): string {
  return sha256Hex(
    canonicalJson({
      prevHash: r.prevHash,
      at: r.at.toISOString(),
      actorId: r.actorId ?? null,
      action: r.action,
      resourceType: r.resourceType,
      resourceId: r.resourceId ?? null,
      detail: r.detail ?? null,
    }),
  );
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock) {}

  /**
   * 감사 로그 한 줄을 덧붙인다. tx 를 주면 그 트랜잭션 안에서 쓴다(행위와 기록이 함께 반영되거나 함께 취소된다).
   * 거부 기록처럼 본 작업이 취소되어도 남아야 하는 것은 tx 없이 부른다.
   */
  async append(e: AuditEvent, tx?: Tx): Promise<void> {
    if (tx) return this.appendIn(tx, e);
    await this.prisma.$transaction((t) => this.appendIn(t, e));
  }

  private async appendIn(tx: Tx, e: AuditEvent): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
    const last = await tx.auditLog.findFirst({ orderBy: { seq: "desc" }, select: { hash: true } });
    const row = {
      prevHash: last?.hash ?? AUDIT_GENESIS,
      at: this.clock.now(),
      actorId: e.actorId ?? null,
      action: e.action,
      resourceType: e.resourceType,
      resourceId: e.resourceId ?? null,
      // DB(jsonb)에서 읽은 값과 같은 모양이 되도록 한 번 직렬화한다
      detail: e.detail ? (JSON.parse(JSON.stringify(e.detail)) as Prisma.JsonObject) : null,
    };
    await tx.auditLog.create({
      data: { ...row, detail: row.detail ?? undefined, hash: auditHash(row) },
    });
  }

  /**
   * 체인 전체를 처음부터 다시 계산해 확인한다.
   *
   * 체인만으로는 "지금 표가 자기 자신과 맞는가"만 알 수 있다: DB 를 고칠 수 있는 사람은 해시를 전부 다시 계산해 넣을 수 있다.
   * 그래서 전에 DB 밖에 적어 둔 고정점(그때의 count 와 headHash)을 주면, 그 지점의 해시가 지금도 같은지 함께 본다.
   *   MATCH: 그대로다 / MISMATCH: 그 앞의 어딘가가 다시 쓰였다 / SHORTER: 그때보다 행이 적다(꼬리가 잘렸다)
   * dbRoleCanRewrite 는 이 서비스의 DB 역할이 로그를 고치거나 비울 수 있는지(소유자이거나 UPDATE·DELETE·TRUNCATE·TRIGGER 권한이 있는지)이다.
   */
  async verify(anchor?: { count: number; hash: string }): Promise<AuditVerification> {
    const dbRoleCanRewrite = await this.dbRoleCanRewrite();
    let prev = AUDIT_GENESIS;
    let count = 0;
    let cursor: bigint | undefined;
    let anchorResult: AuditVerification["anchor"] = null;
    const check = () => {
      if (anchor && count === anchor.count) anchorResult = prev === anchor.hash ? "MATCH" : "MISMATCH";
    };
    check();
    for (;;) {
      const rows = await this.prisma.auditLog.findMany({
        orderBy: { seq: "asc" },
        take: 1000,
        ...(cursor !== undefined ? { where: { seq: { gt: cursor } } } : {}),
      });
      if (rows.length === 0) break;
      for (const r of rows) {
        if (r.prevHash !== prev || auditHash(r) !== r.hash) {
          return { ok: false, count, headHash: prev, brokenAtSeq: r.seq.toString(), anchor: anchor ? (anchorResult ?? "MISMATCH") : null, dbRoleCanRewrite };
        }
        prev = r.hash;
        count++;
        check();
      }
      cursor = rows[rows.length - 1].seq;
    }
    return { ok: true, count, headHash: prev, brokenAtSeq: null, anchor: anchor ? (anchorResult ?? "SHORTER") : null, dbRoleCanRewrite };
  }

  private async dbRoleCanRewrite(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ owner: boolean; priv: boolean }[]>`
      SELECT pg_has_role(current_user, c.relowner, 'USAGE') AS "owner",
             has_table_privilege(current_user, c.oid, 'UPDATE, DELETE, TRUNCATE, TRIGGER') AS "priv"
      FROM pg_class c WHERE c.oid = '"AuditLog"'::regclass`;
    return rows.length === 0 || rows[0].owner || rows[0].priv;
  }
}
