import type { AuditService } from "../audit/audit.service.js";
import type { Tx } from "../common/prisma.service.js";

/**
 * 초안이 바뀌면 그 초안을 두고 승인을 기다리던 확정 요청을 만료시킨다. 승인한 사람이 본 내용과 다른 선거가 확정되지 않게 하기 위해서다.
 * 초안을 바꾸는 모든 길(설정, 위원, 위원의 키, 키 절차, 명부)에서 선거 행을 잠근 트랜잭션 안에서 부른다.
 */
export async function expireFreezeRequest(tx: Tx, audit: AuditService, electionId: string): Promise<void> {
  const pending = await tx.pendingAction.findMany({ where: { electionId, kind: "FREEZE", status: "PENDING" }, select: { id: true } });
  for (const { id } of pending) {
    await tx.pendingAction.update({ where: { id }, data: { status: "EXPIRED" } });
    await audit.append({ actorId: null, action: "action.expire", resourceType: "ELECTION", resourceId: electionId, detail: { actionId: id, kind: "FREEZE", reason: "DRAFT_CHANGED" } }, tx);
  }
}
