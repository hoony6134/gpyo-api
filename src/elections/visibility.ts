import { Injectable } from "@nestjs/common";
import type { ElectionVisibility } from "@prisma/client";
import type { RequestUser } from "../auth/decorators.js";
import { ApiError, notFound, unauthorized } from "../common/errors.js";
import { PrismaService } from "../common/prisma.service.js";
import { ELECTION_MANAGE_PERMISSIONS } from "../rbac/permissions.js";
import { RbacService } from "../rbac/rbac.service.js";

/** 공개 범위의 넓이. 숫자가 클수록 더 많은 사람이 본다. */
export const VISIBILITY_WIDTH: Record<ElectionVisibility, number> = { ELECTORATE: 0, MEMBERS: 1, PUBLIC: 2 };

/** 결과를 공표했거나 선거가 끝난 상태. 이 뒤에는 공개 범위를 좁힐 수 없다: 이미 공고한 것을 거두는 일이 되기 때문이다. */
export const VISIBILITY_SETTLED: readonly string[] = ["PUBLISHED", "CONFIRMED", "CLOSED_UNOPENED", "CANCELLED", "INVALIDATED"];

export type Viewer = {
  loggedIn: boolean;
  /** 선거인 명부에 오른 사람(뒤에 제외된 사람도 포함). 명부 없는 선거에서는 학번이 인증된 모든 사용자 */
  elector: boolean;
  trustee: boolean;
  /** 이 선거에 관리·참관·감사 권한이 있는 사람 (상위 범위에서 물려받은 권한 포함) */
  manager: boolean;
};

/** ok = 본다, login = 로그인하면 본다(401), hidden = 없는 선거처럼 답한다(404) */
export type Verdict = "ok" | "login" | "hidden";

/**
 * 공개 범위의 판정. 선거인·개표 위원·관리자는 어느 범위에서나 본다.
 * ELECTORATE 는 로그인하지 않은 사람에게도 404 다: "로그인하면 볼 수 있다"고 답하면 그 주소에 선거가 있다는 것을 알려 주게 된다.
 */
export function visibilityVerdict(visibility: ElectionVisibility, v: Viewer): Verdict {
  if (visibility === "PUBLIC" || v.elector || v.trustee || v.manager) return "ok";
  if (visibility === "MEMBERS") return v.loggedIn ? "ok" : "login";
  return "hidden";
}

/** 없는 선거와 보이지 않는 선거에 똑같이 쓰는 답. 둘을 가를 수 없어야 한다. */
export const electionNotFound = (): ApiError => notFound("선거를 찾을 수 없습니다.");

@Injectable()
export class VisibilityService {
  constructor(private readonly prisma: PrismaService, private readonly rbac: RbacService) {}

  /**
   * 선거 하나를 가리키는 모든 경로(`elections/:id…`)가 지나는 문. 문지기(AccessGuard)가 권한 확인보다 먼저 부른다.
   * 없는 선거와 볼 수 없는 선거는 같은 404 로 답하고, 로그인하면 볼 수 있는 선거는 401 로 답한다.
   * 볼 수 있는 사람에게는 아무 일도 하지 않는다: 그 뒤의 판정(선거인인지, 권한이 있는지)은 경로마다 그대로다.
   */
  async gate(user: RequestUser | undefined, electionId: string): Promise<void> {
    const e = await this.prisma.election.findUnique({ where: { id: electionId }, select: { id: true, visibility: true, electorateMode: true } });
    if (!e) throw electionNotFound();
    if (e.visibility === "PUBLIC") return;
    const verdict = visibilityVerdict(e.visibility, await this.viewer(user, e));
    if (verdict === "login") throw unauthorized("로그인한 사용자에게만 공개된 선거입니다. 로그인해 주세요.");
    if (verdict === "hidden") throw electionNotFound();
  }

  private async viewer(user: RequestUser | undefined, e: { id: string; visibility: ElectionVisibility; electorateMode: string }): Promise<Viewer> {
    if (!user) return { loggedIn: false, elector: false, trustee: false, manager: false };
    // MEMBERS 는 로그인한 것으로 충분하다. 더 물어볼 것이 없다
    if (e.visibility === "MEMBERS") return { loggedIn: true, elector: false, trustee: false, manager: false };
    const [entry, trustee, perms] = await Promise.all([
      user.studentId
        ? this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId: e.id, studentId: user.studentId } }, select: { id: true } })
        : null,
      this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: e.id, userId: user.id } }, select: { id: true } }),
      this.rbac.permissionsOn(user.id, { type: "ELECTION", id: e.id }),
    ]);
    return {
      loggedIn: true,
      elector: !!entry || (e.electorateMode === "OPEN" && !!user.studentId),
      trustee: !!trustee,
      // 선거 상세를 볼 수 있는 사람과 같은 기준이다
      manager: ELECTION_MANAGE_PERMISSIONS.some((p) => perms.has(p)) || perms.has("audit.view"),
    };
  }
}
