// e2e 시험 도구: 실제 PostgreSQL + 실제 HTTP. 투표함만 프로세스 안의 가짜로 바꾼다.
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  assembleTally, type BoardJson, boardHead, castVote, chainNext, type Choice, decryptionsRequired, dkgNewSecret, dkgStep, type ElectionJson, genesisOf, issuerKey,
  type KeygenJson, keyMode, newToken, token as blindToken, tokenMessage, trusteeDecrypt, trusteeKeygen,
} from "gpyo-crypto";
import { configureApp } from "../src/app.js";
import { AppModule } from "../src/app.module.js";
import { BoxClient, type BoxHead, type BoxRegistration } from "../src/box/box-client.js";
import { Clock } from "../src/common/clock.js";
import { AppConfig, loadConfig } from "../src/common/config.js";
import { ApiError } from "../src/common/errors.js";
import { PrismaService } from "../src/common/prisma.service.js";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://postgres@127.0.0.1:54331/gpyo_api_test";
export const WEB_ORIGIN = "http://localhost:5173";
export const ADMIN_ID = "20255000";

/** 시험에서 시각을 옮길 수 있는 시계 */
export class FakeClock extends Clock {
  private offsetMs = 0;
  override now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  /** 지금이 이 시각이 되도록 맞춘다 */
  set(t: Date) {
    this.offsetMs = t.getTime() - Date.now();
  }
  advance(ms: number) {
    this.offsetMs += ms;
  }
}

/** 프로세스 안의 가짜 투표함. gpyo-crypto 의 test/simulate.ts 와 같은 방법으로 게시판을 만든다. */
export class FakeBox extends BoxClient {
  readonly registered = new Map<string, BoxRegistration>();
  readonly boards = new Map<string, BoardJson>();
  /** 부분 복호화를 낸 위원 번호 */
  readonly decrypted = new Map<string, Set<number>>();
  failNextRegister = false;
  /** 개표 기준 확인을 기다리며 복호화 제출을 막아 둔 선거 */
  readonly held = new Set<string>();
  readonly released: string[] = [];
  readonly sealed: string[] = [];
  /** 앱과 같은 시계. 마감 시각이 지났는지를 진짜 투표함처럼 답한다 */
  now: () => Date = () => new Date();

  async registerElection(id: string, body: BoxRegistration): Promise<void> {
    if (this.failNextRegister) {
      this.failNextRegister = false;
      throw new ApiError(502, "BOX_UNAVAILABLE", "투표함 서비스에 연결할 수 없습니다.");
    }
    if (!this.registered.has(id) && body.holdDecryptions) this.held.add(id);
    this.registered.set(id, structuredClone(body));
    if (!this.boards.has(id)) this.boards.set(id, { format: "gpyo-board/v1", election: body.election, entries: [], tally: null });
  }
  async releaseDecryptions(id: string): Promise<void> {
    this.held.delete(id);
    this.released.push(id);
  }
  async seal(id: string): Promise<void> {
    this.sealed.push(id);
  }
  async getHead(id: string): Promise<BoxHead | null> {
    const b = this.boards.get(id);
    if (!b) return null;
    const reg = this.registered.get(id)!;
    const t = this.now().getTime();
    const status = b.tally ? "TALLIED" : t >= Date.parse(reg.closesAt) ? "CLOSED" : t >= Date.parse(reg.opensAt) ? "OPEN" : "FROZEN";
    return {
      status, count: b.entries.length, chainHash: b.entries.at(-1)?.chainHash ?? genesisOf(b.election),
      decryptions: { submitted: [...(this.decrypted.get(id) ?? [])].sort((x, y) => x - y), required: decryptionsRequired(b.election) },
    };
  }
  async getBoard(id: string): Promise<BoardJson> {
    const b = this.boards.get(id);
    if (!b) throw new ApiError(502, "BOX_UNAVAILABLE", "투표함 서비스에 연결할 수 없습니다.");
    return structuredClone(b);
  }

  /** 유권자의 브라우저 + 투표함: 표를 만들어 게시판에 덧붙인다 */
  cast(id: string, token: string, signature: string, choices: Choice[], revision = 0) {
    const doc = this.boards.get(id)!;
    const v = castVote(doc.election, token, choices);
    const chainHash = chainNext(doc.entries.at(-1)?.chainHash ?? genesisOf(doc.election), token, revision, v.receipt);
    doc.entries.push({ token, signature, revision, ballot: v.ballot, receipt: v.receipt, chainHash });
  }
  /** 위원 한 명이 부분 복호화를 냈다(아직 전원은 아니다) */
  submitDecryption(id: string, index: number) {
    this.decrypted.set(id, (this.decrypted.get(id) ?? new Set()).add(index));
  }
  /**
   * 개표 위원들이 부분 복호화를 냈다. 전원 방식은 전원이, 문턱 방식은 who 에 적은 위원(비우면 앞에서부터 t 명)이 낸다.
   * secrets 는 위원 번호 순서다. 필요한 수에 못 미치면 진짜 투표함처럼 결과를 만들지 않는다.
   */
  decrypt(id: string, secrets: string[], who?: number[]) {
    const doc = this.boards.get(id)!;
    const key = keyMode(doc.election);
    if (key.mode === "all") {
      doc.tally = assembleTally(doc, secrets.map((x, i) => trusteeDecrypt(doc, i, x, boardHead(doc))));
      secrets.forEach((_, i) => this.submitDecryption(id, i));
      return;
    }
    const idx = [...(who ?? Array.from({ length: key.t }, (_, i) => i))].sort((a, b) => a - b);
    const expected = boardHead(doc);
    idx.forEach((i) => this.submitDecryption(id, i));
    if (idx.length < key.t) return;
    doc.tally = assembleTally(doc, idx.map((i) => trusteeDecrypt(doc, i, secrets[i], expected)), idx);
  }
}

export type Res<T = any> = { status: number; body: T; headers: Headers }; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Ctx = {
  app: INestApplication;
  url: string;
  prisma: PrismaService;
  clock: FakeClock;
  box: FakeBox;
  config: AppConfig;
  call: (method: string, path: string, opts?: { token?: string; body?: unknown; form?: FormData; headers?: Record<string, string> }) => Promise<Res>;
  login: (studentId: string, name?: string) => Promise<{ token: string; id: string }>;
  close: () => Promise<void>;
};

export function testEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    DATABASE_URL,
    AUTH_MODE: "dev",
    SESSION_SECRET: randomBytes(32).toString("hex"),
    SESSION_TTL_MIN: "5256000",
    ISSUER_KEK: randomBytes(32).toString("hex"),
    BOX_URL: "http://127.0.0.1:9",
    BOX_PUBLIC_URL: "https://box.example.test",
    BOX_SIGNING_KEY: randomBytes(32).toString("hex"),
    WEB_ORIGIN,
    SYSTEM_ADMIN_SUBS: `dev:${ADMIN_ID}`,
    ...extra,
  };
}

/** 앱을 임의 포트에 띄운다. reset 이면 DB 를 비운다. */
export async function startApp(opts: { env?: Record<string, string>; reset?: boolean } = {}): Promise<Ctx> {
  const config = loadConfig(testEnv(opts.env));
  const clock = new FakeClock();
  const box = new FakeBox();
  box.now = () => clock.now();
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AppConfig).useValue(config)
    .overrideProvider(Clock).useValue(clock)
    .overrideProvider(BoxClient).useValue(box)
    .compile();
  const app = mod.createNestApplication({ logger: ["error"] });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  // 시험은 같은 프로세스에서 복호화를 몇 초씩 동기로 돌린다. 그동안 쉬던 연결의 유지 시간이 지나면
  // 다음 요청이 닫히는 연결에 실려 ECONNRESET 이 난다. 시험 서버에서는 유지 시간을 두지 않는다.
  (app.getHttpServer() as import("node:http").Server).keepAliveTimeout = 0;
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/v1`;
  const prisma = app.get(PrismaService);
  if (opts.reset !== false) await resetDb(prisma);

  const call: Ctx["call"] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...o.headers };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let body: string | FormData | undefined;
    if (o.form) body = o.form;
    else if (o.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(o.body);
    }
    const res = await fetch(url + path, { method, headers, body });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* JSON 이 아니면 글자 그대로 */
    }
    return { status: res.status, body: parsed, headers: res.headers };
  };
  const login: Ctx["login"] = async (studentId, name = "김지스트") => {
    const r = await call("POST", "/auth/dev-login", { body: { studentId, name, email: `s${studentId}@gm.gist.ac.kr` } });
    if (r.status !== 200) throw new Error(`dev-login ${studentId}: ${r.status} ${JSON.stringify(r.body)}`);
    return { token: r.body.token, id: r.body.user.id };
  };
  return { app, url, prisma, clock, box, config, call, login, close: () => app.close() };
}

export async function resetDb(prisma: PrismaService): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  // 감사 로그는 TRUNCATE 도 트리거로 막혀 있다. 시험 DB 를 비울 때만 표 소유자로서 잠시 끈다(한 트랜잭션).
  await prisma.$transaction([
    prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_no_truncate"`),
    prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`),
    prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" ENABLE TRIGGER "AuditLog_no_truncate"`),
  ]);
}

/** 가짜 학번: 2025 5 NNN */
export const sid = (n: number) => `20255${String(n).padStart(3, "0")}`;

export type Org = { admin: { token: string; id: string }; orgAdmin: { token: string; id: string }; orgId: string };

/** 시스템 관리자가 조직을 만들고 조직 관리자를 지정한다 */
export async function setupOrg(ctx: Ctx, slug = "house"): Promise<Org> {
  const admin = await ctx.login(ADMIN_ID, "관리자");
  const orgAdmin = await ctx.login(sid(999), "조직관리자");
  const org = await ctx.call("POST", "/orgs", { token: admin.token, body: { slug, name: "하우스연합회" } });
  if (org.status !== 201) throw new Error(`org: ${JSON.stringify(org.body)}`);
  const g = await ctx.call("POST", "/grants", {
    token: admin.token,
    body: { userId: orgAdmin.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: org.body.id },
  });
  if (g.status !== 201) throw new Error(`grant: ${JSON.stringify(g.body)}`);
  return { admin, orgAdmin, orgId: org.body.id };
}

export type Draft = {
  electionId: string;
  groupId: string;
  versionId: string;
  trustees: { token: string; id: string; x?: string }[];
};

export type ElectionOpts = {
  members?: { studentId: string; name: string; email?: string; category?: string }[];
  count?: number;
  trustees?: number;
  rules?: Record<string, unknown>;
  turnoutVisibility?: "NONE" | "ELECTORATE" | "PUBLIC";
  turnoutRefreshMin?: number;
  categoryFilter?: string;
  contests?: unknown[];
  opensInMs?: number;
  durationMs?: number;
  name?: string;
  ballotType?: "SECRET" | "OPEN";
  approvalRules?: Record<string, unknown>;
  /** 문턱 방식: 개표에 필요한 위원 수 t */
  threshold?: number;
};

let seq = 0;

/** 명단 → 초안 → 개표 위원 지정까지 */
export async function setupDraft(ctx: Ctx, org: Org, o: ElectionOpts = {}): Promise<Draft> {
  const t = org.orgAdmin.token;
  const name = o.name ?? `명단 ${++seq}`;
  const group = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t, body: { name } });
  const rows = o.members ?? Array.from({ length: o.count ?? 5 }, (_, i) => ({ studentId: sid(i + 1), name: "김지스트" }));
  const ver = await ctx.call("POST", `/groups/${group.body.id}/versions`, { token: t, body: { rows } });
  if (ver.status !== 201) throw new Error(`roster: ${JSON.stringify(ver.body)}`);
  const now = ctx.clock.now().getTime();
  const opensAt = new Date(now + (o.opensInMs ?? 3_600_000));
  const el = await ctx.call("POST", `/orgs/${org.orgId}/elections`, {
    token: t,
    body: {
      title: "제16대 G하우스장 선거",
      opensAt: opensAt.toISOString(),
      closesAt: new Date(opensAt.getTime() + (o.durationMs ?? 86_400_000)).toISOString(),
      contests: o.contests ?? [
        { title: "하우스장", type: "SINGLE", options: [{ label: "기호 1", number: 1 }, { label: "기호 2", number: 2 }, { label: "기권" }] },
        { title: "회칙 개정", type: "YES_NO" },
      ],
      rules: o.rules ?? { revote: false },
      groupVersionId: ver.body.versionId,
      ...(o.categoryFilter ? { categoryFilter: o.categoryFilter } : {}),
      turnoutVisibility: o.turnoutVisibility ?? "NONE",
      turnoutRefreshMin: o.turnoutRefreshMin ?? 10,
      ballotType: o.ballotType ?? "SECRET",
      ...(o.approvalRules ? { approvalRules: o.approvalRules } : {}),
      ...(o.threshold ? { keyMode: "THRESHOLD", keyThreshold: o.threshold } : {}),
    },
  });
  if (el.status !== 201) throw new Error(`election: ${JSON.stringify(el.body)}`);
  const trustees: Draft["trustees"] = [];
  for (let i = 0; i < (o.trustees ?? 2); i++) trustees.push(await ctx.login(sid(900 + i), `위원${i}`));
  const tr = await ctx.call("PUT", `/elections/${el.body.id}/trustees`, { token: t, body: { userIds: trustees.map((x) => x.id) } });
  if (tr.status !== 200) throw new Error(`trustees: ${JSON.stringify(tr.body)}`);
  return { electionId: el.body.id, groupId: group.body.id, versionId: ver.body.versionId, trustees };
}

/** 위원들이 실제 키(trusteeKeygen)를 만들어 내고, 관리자가 확정한다 */
export async function freeze(ctx: Ctx, org: Org, d: Draft): Promise<ElectionJson> {
  for (const [i, tr] of d.trustees.entries()) {
    const k = trusteeKeygen(d.electionId, i);
    tr.x = k.x;
    const r = await ctx.call("POST", `/elections/${d.electionId}/trustees/me/key`, { token: tr.token, body: k.pub });
    if (r.status !== 200) throw new Error(`key ${i}: ${JSON.stringify(r.body)}`);
  }
  const r = await ctx.call("POST", `/elections/${d.electionId}/freeze`, { token: org.orgAdmin.token });
  if (r.status !== 200) throw new Error(`freeze: ${JSON.stringify(r.body)}`);
  return ctx.box.registered.get(d.electionId)!.election;
}

/** 위원의 기기가 하는 일 한 번: 기록을 받아 dkgStep 을 돌리고, 올릴 것이 있으면 올린다. 돌려주는 값은 dkgStep 의 action 이다. */
export async function keygenTurn(ctx: Ctx, d: Draft, i: number): Promise<string> {
  const tr = d.trustees[i];
  tr.x ??= dkgNewSecret();
  const E = `/elections/${d.electionId}/keygen`;
  const view = await ctx.call("GET", E, { token: tr.token });
  if (view.status !== 200) throw new Error(`keygen get ${i}: ${JSON.stringify(view.body)}`);
  const kg = view.body.keygen as KeygenJson;
  const step = dkgStep(d.electionId, kg, i, tr.x);
  const post = (kind: string, record: unknown) => ctx.call("POST", E, { token: tr.token, body: { ceremony: kg.ceremony, kind, record } });
  if (step.action === "key" || step.action === "deal" || step.action === "confirm") {
    const r = await post(step.action, step.record);
    if (r.status !== 200) throw new Error(`keygen ${step.action} ${i}: ${JSON.stringify(r.body)}`);
  } else if (step.action === "complaints") {
    for (const c of step.records) {
      const r = await post("complaint", c);
      if (r.status !== 200) throw new Error(`keygen complaint ${i}: ${JSON.stringify(r.body)}`);
    }
  }
  return step.action;
}

/** 위원 전원이 키 절차의 세 단계를 차례로 마친다. 끝난 기록을 돌려준다. */
export async function runKeygen(ctx: Ctx, d: Draft): Promise<KeygenJson> {
  for (let round = 0; round < 3; round++) for (let i = 0; i < d.trustees.length; i++) await keygenTurn(ctx, d, i);
  const view = await ctx.call("GET", `/elections/${d.electionId}/keygen`, { token: d.trustees[0].token });
  if (view.body.stage !== "complete") throw new Error(`keygen: ${JSON.stringify({ stage: view.body.stage, waiting: view.body.waiting })}`);
  return view.body.keygen;
}

/** 문턱 방식: 위원들이 키 절차를 마치고, 관리자가 확정한다 */
export async function freezeThreshold(ctx: Ctx, org: Org, d: Draft): Promise<ElectionJson> {
  await runKeygen(ctx, d);
  const r = await ctx.call("POST", `/elections/${d.electionId}/freeze`, { token: org.orgAdmin.token });
  if (r.status !== 200) throw new Error(`freeze: ${JSON.stringify(r.body)}`);
  return ctx.box.registered.get(d.electionId)!.election;
}

/** 조직 관리자가 조직 범위의 역할을 준 사용자 (다자 승인의 두 번째·세 번째 관리자 등) */
export async function member(ctx: Ctx, org: Org, n: number, role = "ELECTION_ADMIN", name = `관리자${n}`): Promise<{ token: string; id: string }> {
  const u = await ctx.login(sid(n), name);
  const g = await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: u.id, role, resourceType: "ORGANIZATION", resourceId: org.orgId } });
  if (g.status !== 201) throw new Error(`grant: ${JSON.stringify(g.body)}`);
  return u;
}

/** 유권자의 브라우저가 하는 일: 토큰을 뽑아 가리고, 발급받아 가림을 벗긴다 */
export async function obtainToken(ctx: Ctx, election: ElectionJson, userToken: string) {
  const token = newToken();
  const msg = tokenMessage(election.id, token);
  const pk = issuerKey(election);
  const { blinded, inv } = blindToken.blind(pk, msg);
  const res = await ctx.call("POST", `/elections/${election.id}/token`, { token: userToken, body: { blinded: Buffer.from(blinded).toString("hex") } });
  if (res.status !== 200) return { res, token, signature: null as string | null };
  const sig = blindToken.finalize(pk, msg, Uint8Array.from(Buffer.from(res.body.blindSig, "hex")), inv);
  return { res, token, signature: Buffer.from(sig).toString("hex") };
}

export const blindedFor = (election: ElectionJson): string =>
  Buffer.from(blindToken.blind(issuerKey(election), tokenMessage(election.id, newToken())).blinded).toString("hex");
