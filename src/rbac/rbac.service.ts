import { Injectable } from "@nestjs/common";
import type { Grant, ResourceType } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { Clock } from "../common/clock.js";
import { forbidden, notFound } from "../common/errors.js";
import { PrismaService } from "../common/prisma.service.js";
import { type Permission, ROLE_PERMISSIONS } from "./permissions.js";

export type ResourceRef = { type: ResourceType; id: string | null };

const key = (r: ResourceRef) => `${r.type}:${r.id ?? ""}`;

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
   * 조직을 id 또는 slug 로 찾는다. 개인 공간은 단체가 아니므로 없는 것으로 답한다:
   * 단체를 가리키는 경로(이름 바꾸기, 확인 표시, 명단, 단체 범위의 권한 부여)는 모두 여기를 지난다.
   */
  async findOrg(idOrSlug: string) {
    const org = await this.prisma.organization.findFirst({ where: { personal: false, OR: [{ id: idOrSlug }, { slug: idOrSlug }] } });
    if (!org) throw notFound("조직을 찾을 수 없습니다.");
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
        const org = await this.findOrg(ref.id ?? "");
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
