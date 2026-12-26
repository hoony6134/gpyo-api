import { Injectable } from "@nestjs/common";
import type { Grant, ResourceType } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { Clock } from "../common/clock.js";
import { forbidden, notFound } from "../common/errors.js";
import { PrismaService } from "../common/prisma.service.js";
import { type Permission, ROLE_PERMISSIONS } from "./permissions.js";

export type ResourceRef = { type: ResourceType; id: string | null };

const key = (r: ResourceRef) => `${r.type}:${r.id ?? ""}`;

/**
 * 단체 id 처럼 생긴 문자열인가(Prisma 의 cuid: c 로 시작하는 소문자·숫자 25자).
 * 단체는 id 로도 주소 이름(slug)으로도 가리킬 수 있으므로, slug 가 어떤 단체의 id 와 같아질 수 있으면 안 된다.
 */
export const looksLikeOrgId = (s: string): boolean => /^c[a-z0-9]{24}$/.test(s);

export const grantAllows = (g: Pick<Grant, "role" | "permission">, perm: Permission): boolean =>
  g.permission === perm || (g.role !== null && ROLE_PERMISSIONS[g.role].includes(perm));

@Injectable()
export class RbacService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
  ) {}

  /**
   * 조직을 id 로 찾고, 그런 id 가 없을 때만 slug 로 찾는다. 개인 공간은 단체가 아니므로 없는 것으로 답한다:
   * 단체를 가리키는 경로(이름 바꾸기, 확인 표시, 명단, 선거 만들기)는 모두 여기를 지난다.
   *
   * 늘 id 가 먼저다. id 와 slug 를 한 번에(OR 로) 찾으면 다른 단체의 id 를 slug 로 가진 단체가 있을 때
   * 어느 쪽이 나올지 정해지지 않는다. 그런 slug 는 만들 때도 막고(POST /orgs) DB 의 CHECK 로도 막는다.
   */
  async findOrg(idOrSlug: string) {
    const org =
      (await this.prisma.organization.findUnique({ where: { id: idOrSlug } })) ??
      (await this.prisma.organization.findUnique({ where: { slug: idOrSlug } }));
    if (!org || org.personal) throw notFound("조직을 찾을 수 없습니다.");
    return org;
  }

  /** 이 사람의 개인 공간. 단체 없이 투표를 만든 적이 없으면 null. */
  personalOrgOf(userId: string) {
    return this.prisma.organization.findUnique({ where: { personalOwnerId: userId }, select: { id: true } });
  }

  /**
   * 자원과 그 상위 범위. 상위 범위의 부여는 하위로 상속된다 (시스템 › 조직 › 선거 묶음 › 선거, 조직 › 명단).
   * 자원이 없으면 404.
   */
  async chain(ref: ResourceRef): Promise<ResourceRef[]> {
    const system: ResourceRef = { type: "SYSTEM", id: null };
    switch (ref.type) {
      case "SYSTEM":
        return [system];
      case "ORGANIZATION": {
        // 권한은 id 로만 따진다. 주소 이름(slug)은 경로를 받는 쪽(AccessGuard, findOrg)이 먼저 id 로 바꿔서 넘긴다.
        const org = await this.prisma.organization.findUnique({ where: { id: ref.id ?? "" }, select: { id: true, personal: true } });
        if (!org || org.personal) throw notFound("조직을 찾을 수 없습니다.");
        return [{ type: "ORGANIZATION", id: org.id }, system];
      }
      case "ELECTION_EVENT": {
        const ev = await this.prisma.electionEvent.findUnique({ where: { id: ref.id ?? "" }, select: { id: true, orgId: true } });
        if (!ev) throw notFound("선거 묶음을 찾을 수 없습니다.");
        return [{ type: "ELECTION_EVENT", id: ev.id }, { type: "ORGANIZATION", id: ev.orgId }, system];
      }
      case "ELECTION": {
        const e = await this.prisma.election.findUnique({ where: { id: ref.id ?? "" }, select: { id: true, orgId: true, eventId: true } });
        if (!e) throw notFound("선거를 찾을 수 없습니다.");
        const out: ResourceRef[] = [{ type: "ELECTION", id: e.id }];
        if (e.eventId) out.push({ type: "ELECTION_EVENT", id: e.eventId });
        out.push({ type: "ORGANIZATION", id: e.orgId }, system);
        return out;
      }
      case "GROUP": {
        const g = await this.prisma.group.findUnique({ where: { id: ref.id ?? "" }, select: { id: true, orgId: true } });
        if (!g) throw notFound("명단을 찾을 수 없습니다.");
        return [{ type: "GROUP", id: g.id }, { type: "ORGANIZATION", id: g.orgId }, system];
      }
    }
  }

  /** 지금 유효한 부여 (회수되지 않았고 만료 전) */
  activeGrants(userId: string) {
    const now = this.clock.now();
    return this.prisma.grant.findMany({
      where: { userId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      orderBy: { createdAt: "asc" },
    });
  }

  /** 이 자원(과 상위 범위)에 걸린 부여로 사용자가 가진 권한 전부 */
  async permissionsOn(userId: string, ref: ResourceRef): Promise<Set<string>> {
    const scopes = new Set((await this.chain(ref)).map(key));
    const out = new Set<string>();
    for (const g of await this.activeGrants(userId)) {
      if (!scopes.has(key({ type: g.resourceType, id: g.resourceId }))) continue;
      if (g.permission) out.add(g.permission);
      if (g.role) for (const p of ROLE_PERMISSIONS[g.role]) out.add(p);
    }
    return out;
  }

  /**
   * 이 자원에서 perms 를 모두 가진 상태가 언제까지 이어지는가. 끝이 없으면 null.
   * 권한마다 그 권한을 주는 부여 가운데 가장 늦게 끝나는 것을 보고, 그중 가장 이른 시각을 돌려준다.
   * 갖고 있지 않은 권한은 세지 않는다(가졌는지는 부르는 쪽이 따로 확인한다).
   */
  async authorityUntil(userId: string, perms: readonly Permission[], ref: ResourceRef): Promise<Date | null> {
    const scopes = new Set((await this.chain(ref)).map(key));
    const grants = (await this.activeGrants(userId)).filter((g) => scopes.has(key({ type: g.resourceType, id: g.resourceId })));
    let until: Date | null = null;
    for (const p of perms) {
      const ends = grants.filter((g) => grantAllows(g, p)).map((g) => g.expiresAt);
      if (ends.length === 0 || ends.some((t) => t === null)) continue;
      const last = new Date(Math.max(...ends.map((t) => t!.getTime())));
      if (until === null || last < until) until = last;
    }
    return until;
  }

  /**
   * cutoff 보다 먼저 받아 지금도 유효한 부여로 이 권한을 갖고 있는가.
   * 다자 승인에서 승인할 자격을 따질 때 쓴다: 승인자 수를 잠근 뒤(선거 확정 뒤)에 새로 받은 권한은 세지 않는다.
   */
  async heldSince(userId: string, perm: Permission, ref: ResourceRef, cutoff: Date): Promise<boolean> {
    const scopes = new Set((await this.chain(ref)).map(key));
    return (await this.activeGrants(userId)).some(
      (g) => g.createdAt < cutoff && grantAllows(g, perm) && scopes.has(key({ type: g.resourceType, id: g.resourceId })),
    );
  }

  async can(userId: string, perm: Permission, ref: ResourceRef): Promise<boolean> {
    return (await this.permissionsOn(userId, ref)).has(perm);
  }

  /** 권한이 없으면 거부 사실을 감사 로그에 남기고 403. */
  async require(userId: string, perm: Permission, ref: ResourceRef): Promise<void> {
    const scopes = await this.chain(ref);
    if ((await this.permissionsOn(userId, ref)).has(perm)) return;
    await this.audit.append({ actorId: userId, action: `${perm}.denied`, resourceType: scopes[0].type, resourceId: scopes[0].id });
    throw forbidden("이 작업을 할 권한이 없습니다.");
  }
}
