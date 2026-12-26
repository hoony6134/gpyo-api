import type { Role } from "@prisma/client";

/** 가장 작은 행위 단위 (DESIGN 7.2) */
export const PERMISSIONS = [
  "org.create",
  "org.verify",
  "org.quota",
  "election.create",
  "election.edit",
  "election.freeze",
  "election.close",
  "election.extend",
  "election.cancel",
  "electorate.view",
  "electorate.upload",
  "electorate.participation",
  "group.manage",
  "group.use",
  "eligibility.review",
  "tally.run",
  "result.publish",
  "turnout.view_aggregate",
  "turnout.view_names",
  "result.view_ballots",
  "audit.view",
  "grant.manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const isPermission = (s: string): s is Permission => (PERMISSIONS as readonly string[]).includes(s);

/**
 * 기본 역할 → 권한 (DESIGN 7.3).
 * SYSTEM_ADMIN 에는 명부·선거 권한이 없다: 조직을 만들고 권한을 주는 일만 한다.
 * TRUSTEE 는 권한 묶음이 아니라 선거의 Trustee 행으로 판정한다.
 */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  SYSTEM_ADMIN: ["org.create", "org.verify", "org.quota", "grant.manage", "audit.view"],
  ORG_ADMIN: [
    "election.create", "election.edit", "election.freeze", "election.close", "election.extend", "election.cancel",
    "electorate.view", "electorate.upload", "group.manage", "group.use", "eligibility.review",
    "tally.run", "result.publish", "turnout.view_aggregate", "turnout.view_names", "electorate.participation", "result.view_ballots", "audit.view", "grant.manage",
  ],
  ELECTION_ADMIN: [
    "election.edit", "election.freeze", "election.close", "election.extend", "election.cancel", "group.use", "eligibility.review",
    "tally.run", "result.publish", "turnout.view_aggregate", "turnout.view_names", "electorate.participation", "result.view_ballots", "audit.view",
  ],
  ROSTER_MANAGER: ["electorate.view", "electorate.upload", "group.manage", "group.use"],
  ELIGIBILITY_REVIEWER: ["electorate.view", "eligibility.review"],
  TRUSTEE: [],
  OBSERVER: ["turnout.view_aggregate", "audit.view"],
  AUDITOR: ["turnout.view_aggregate", "audit.view", "electorate.view"],
};

/** 선거를 관리하는 사람에게만 있는 권한. 선거 목록·상세를 볼 수 있는지 판단할 때 쓴다. */
export const ELECTION_MANAGE_PERMISSIONS: readonly Permission[] = [
  "election.edit", "election.freeze", "election.close", "election.extend", "election.cancel", "tally.run", "result.publish",
  "turnout.view_aggregate", "turnout.view_names", "electorate.participation", "result.view_ballots", "eligibility.review", "grant.manage",
];

/** 선거 하나에 걸어 줄 수 있는 역할. 조직·명단·시스템을 다루는 역할은 선거 범위에 주지 않는다. */
export const ELECTION_SCOPE_ROLES: readonly Role[] = ["ELECTION_ADMIN", "ELIGIBILITY_REVIEWER", "OBSERVER", "AUDITOR"];

/**
 * 시스템 범위에 걸어 줄 수 있는 역할. 시스템 범위의 부여는 모든 단체·선거·명단으로 상속되므로,
 * 명단과 선거를 다루는 역할(단체 관리자 등)을 여기에 걸면 "시스템 관리자는 표와 명부를 보지 않는다"는 원칙이 깨진다.
 */
export const SYSTEM_SCOPE_ROLES: readonly Role[] = ["SYSTEM_ADMIN", "AUDITOR"];

/** pg_advisory_xact_lock(키, 사용자 해시): 같은 사람의 단체 만들기(개인 공간 포함)와 한도 요청을 한 줄로 세운다 */
export const ORG_LOCK_KEY = 7_496_002;
