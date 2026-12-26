/** 환경 변수로 받는 설정. 빠졌거나 형식이 틀리면 시작할 때 바로 실패한다. */
export class AppConfig {
  databaseUrl!: string;
  port!: number;
  /** CORS 로 허용할 출처 (gpyo-web) */
  webOrigins!: string[];
  authMode!: "oidc" | "dev";
  oidc!: {
    issuer: string;
    audience: string;
    jwksUrl: string;
    /** ID 토큰이 발급된 뒤 이 시간(초)이 지나면 받지 않는다 */
    maxTokenAgeSec: number;
    studentIdClaim: string;
    studentIdVerifiedClaim: string;
    nameClaim: string;
    emailClaim: string;
    /** 이메일 클레임 전체(소문자)가 맞아야 하는 형식. null 이면 확인하지 않는다(OIDC_EMAIL_DOMAINS=*) */
    emailPattern: RegExp | null;
  } | null;
  sessionSecret!: Uint8Array;
  sessionTtlMin!: number;
  /** 처음 로그인할 때 SYSTEM_ADMIN 을 받는 OIDC sub */
  systemAdminSubs!: Set<string>;
  undergradRegex!: RegExp;
  /**
   * 명부의 메일과 로그인한 계정의 메일을 견줄지. off: 견주지 않는다 / match: 명부에 메일이 적힌 선거인은 같아야 한다 /
   * require: 명부에 메일이 없는 선거인도 받지 않는다
   */
  rosterEmailStrict!: "off" | "match" | "require";

  /**
   * 엄격 모드(ROSTER_EMAIL_STRICT)에서 이 선거인을 받는가. 선거인은 학번으로 찾지만, 학번은 로그인 서비스가 알려 주는 값 하나에 달려 있다.
   * 명부에 메일이 함께 있으면 로그인한 계정의 메일도 같아야 받는다: 학번만 맞춰서는 남의 몫을 받을 수 없게 된다.
   */
  rosterEmailAccepts(rosterEmail: string | null, accountEmail: string): boolean {
    if (this.rosterEmailStrict === "off") return true;
    if (!rosterEmail) return this.rosterEmailStrict === "match";
    return rosterEmail.trim().toLowerCase() === accountEmail.trim().toLowerCase();
  }
  /** 발급 키 비밀 지수를 감싸는 AES-256-GCM 키 (32바이트) */
  issuerKek!: Uint8Array;
  /** gpyo-api 가 투표함을 부를 때 쓰는 주소 */
  boxUrl!: string;
  /** 브라우저에 알려 주는 투표함 주소 */
  boxPublicUrl!: string;
  /** 내부 호출 서명용 Ed25519 비밀키 (32바이트) */
  boxSigningKey!: Uint8Array;
  /** 내부 호출 서명(v2)에 넣는 투표함의 식별자. 투표함의 BOX_ID 와 같은 값. 없으면 예전 형식(v1)으로 서명한다 */
  boxId!: string | null;
  /** 개표 요청 한 번이 게시판 검증에 쓰는 시간(ms). 넘으면 멈추고 다음 요청에서 이어서 한다 */
  tallyBudgetMs!: number;
}

type Env = Record<string, string | undefined>;

const HEX = /^[0-9a-fA-F]*$/;

function hexBytes(env: Env, name: string, len: number): Uint8Array {
  const v = (env[name] ?? "").trim();
  if (!HEX.test(v) || v.length !== len * 2) throw new Error(`${name}: 16진 ${len * 2}자(${len}바이트)여야 합니다`);
  return Uint8Array.from(Buffer.from(v, "hex"));
}

function required(env: Env, name: string): string {
  const v = (env[name] ?? "").trim();
  if (!v) throw new Error(`${name}: 설정되지 않았습니다`);
  return v;
}

const stripSlash = (s: string) => s.replace(/\/+$/, "");

/** 운영 환경에서 dev 로그인을 켜려면 ALLOW_DEV_LOGIN_IN_PRODUCTION 에 이 문장을 그대로 적어야 한다 */
export const DEV_LOGIN_OVERRIDE = "anyone-can-log-in-as-anyone";

/**
 * 학생 메일 주소 형식. 주소 전체가 맞아야 한다: 로컬 부분은 영문 소문자·숫자와 . _ - 만(64자까지),
 * 도메인은 OIDC_EMAIL_DOMAINS 에 적은 것 중 하나와 글자 그대로 같아야 한다. 따옴표·공백·@ 가 든 주소는 맞지 않는다.
 */
function emailPatternOf(env: Env): RegExp | null {
  const raw = (env.OIDC_EMAIL_DOMAINS ?? "gm.gist.ac.kr").trim();
  if (raw === "*") return null;
  const domains = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (domains.length === 0 || domains.some((d) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(d))) {
    throw new Error("OIDC_EMAIL_DOMAINS: 도메인을 쉼표로 구분해 적어 주세요 (예: gm.gist.ac.kr). 확인하지 않으려면 *");
  }
  return new RegExp(`^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?@(?:${domains.map((d) => d.replaceAll(".", "\\.")).join("|")})$`);
}

export function loadConfig(env: Env = process.env): AppConfig {
  const c = new AppConfig();
  c.databaseUrl = required(env, "DATABASE_URL");
  c.port = Number(env.PORT ?? 3001);
  c.webOrigins = (env.WEB_ORIGIN ?? "").split(",").map((s) => stripSlash(s.trim())).filter(Boolean);

  const mode = (env.AUTH_MODE ?? "oidc").trim();
  if (mode !== "oidc" && mode !== "dev") throw new Error("AUTH_MODE: oidc 또는 dev 여야 합니다");
  // dev 로그인은 아무나 아무 학번으로 들어올 수 있는 문이다. 운영 환경에서는 시작하지 않는다.
  const production = env.NODE_ENV?.trim() === "production" || env.VERCEL_ENV?.trim() === "production";
  if (mode === "dev" && production && env.ALLOW_DEV_LOGIN_IN_PRODUCTION?.trim() !== DEV_LOGIN_OVERRIDE) {
    throw new Error(
      "AUTH_MODE: 운영 환경(NODE_ENV=production 또는 VERCEL_ENV=production)에서는 dev 를 쓸 수 없습니다. " +
        `시험용 배포라서 꼭 필요하면 ALLOW_DEV_LOGIN_IN_PRODUCTION=${DEV_LOGIN_OVERRIDE} 를 함께 설정하세요`,
    );
  }
  c.authMode = mode;
  const hasOidc = !!(env.OIDC_ISSUER || env.OIDC_AUDIENCE || env.OIDC_JWKS_URL);
  if (mode === "oidc" || hasOidc) {
    c.oidc = {
      issuer: required(env, "OIDC_ISSUER"),
      audience: required(env, "OIDC_AUDIENCE"),
      jwksUrl: required(env, "OIDC_JWKS_URL"),
      maxTokenAgeSec: Number(env.OIDC_MAX_TOKEN_AGE_SEC ?? 600),
      studentIdClaim: env.OIDC_STUDENT_ID_CLAIM?.trim() || "student_id",
      studentIdVerifiedClaim: env.OIDC_STUDENT_ID_VERIFIED_CLAIM?.trim() || "is_student_id_verified",
      nameClaim: env.OIDC_NAME_CLAIM?.trim() || "name",
      emailClaim: env.OIDC_EMAIL_CLAIM?.trim() || "email",
      emailPattern: emailPatternOf(env),
    };
    if (!Number.isFinite(c.oidc.maxTokenAgeSec) || c.oidc.maxTokenAgeSec <= 0) throw new Error("OIDC_MAX_TOKEN_AGE_SEC: 양수여야 합니다");
    // 서명 키를 받아 오는 길이 평문이면 중간에서 키를 바꿔 낼 수 있다
    if (production && !/^https:\/\//i.test(c.oidc.jwksUrl)) throw new Error("OIDC_JWKS_URL: 운영 환경에서는 https 주소여야 합니다");
  } else {
    c.oidc = null;
  }

  const secret = required(env, "SESSION_SECRET");
  if (secret.length < 32) throw new Error("SESSION_SECRET: 32자 이상이어야 합니다");
  c.sessionSecret = new TextEncoder().encode(secret);
  c.sessionTtlMin = Number(env.SESSION_TTL_MIN ?? 720);
  if (!Number.isFinite(c.sessionTtlMin) || c.sessionTtlMin <= 0) throw new Error("SESSION_TTL_MIN: 양수여야 합니다");

  c.systemAdminSubs = new Set((env.SYSTEM_ADMIN_SUBS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  c.undergradRegex = new RegExp(env.UNDERGRAD_REGEX?.trim() || "^20\\d{2}5\\d{3}$");
  const strict = env.ROSTER_EMAIL_STRICT?.trim() || "off";
  if (strict !== "off" && strict !== "match" && strict !== "require") throw new Error("ROSTER_EMAIL_STRICT: off, match, require 중 하나여야 합니다");
  c.rosterEmailStrict = strict;

  c.issuerKek = hexBytes(env, "ISSUER_KEK", 32);
  c.boxUrl = stripSlash(required(env, "BOX_URL"));
  c.boxPublicUrl = stripSlash(env.BOX_PUBLIC_URL?.trim() || c.boxUrl);
  c.boxSigningKey = hexBytes(env, "BOX_SIGNING_KEY", 32);
  c.boxId = env.BOX_ID?.trim() || null;
  if (c.boxId !== null && !/^[A-Za-z0-9._~:/-]{1,200}$/.test(c.boxId)) throw new Error("BOX_ID: 영문자·숫자와 . _ ~ : / - 만, 200자까지 쓸 수 있습니다");
  c.tallyBudgetMs = Number(env.TALLY_BUDGET_MS ?? 25_000);
  if (!Number.isFinite(c.tallyBudgetMs) || c.tallyBudgetMs < 0) throw new Error("TALLY_BUDGET_MS: 0 이상이어야 합니다");
  return c;
}
