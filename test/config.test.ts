import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEV_LOGIN_OVERRIDE, loadConfig } from "../src/common/config.js";
import { testEnv } from "./helpers.js";

const oidc = { AUTH_MODE: "oidc", OIDC_ISSUER: "https://idp.example.test", OIDC_AUDIENCE: "gpyo-web", OIDC_JWKS_URL: "https://idp.example.test/jwks" };

describe("설정: 운영 환경에서는 개발용 로그인으로 시작하지 않는다", () => {
  it("AUTH_MODE=dev 는 NODE_ENV=production 이나 VERCEL_ENV=production 에서 시작을 거부한다", () => {
    assert.equal(loadConfig(testEnv()).authMode, "dev");
    assert.equal(loadConfig(testEnv({ NODE_ENV: "development", VERCEL_ENV: "preview" })).authMode, "dev");
    const production: Record<string, string>[] = [{ NODE_ENV: "production" }, { VERCEL_ENV: "production" }, { NODE_ENV: " production " }];
    for (const extra of production) {
      assert.throws(() => loadConfig(testEnv(extra)), /AUTH_MODE/);
      // OIDC 설정이 함께 있어도(두 로그인이 모두 열리는 구성) 거부한다
      assert.throws(() => loadConfig(testEnv({ ...oidc, AUTH_MODE: "dev", ...extra })), /AUTH_MODE/);
      assert.throws(() => loadConfig(testEnv({ ...extra, ALLOW_DEV_LOGIN_IN_PRODUCTION: "true" })), /AUTH_MODE/);
    }
  });

  it("문장을 그대로 적은 예외 설정이 있을 때만 운영 환경에서 dev 로 시작한다", () => {
    const c = loadConfig(testEnv({ NODE_ENV: "production", ALLOW_DEV_LOGIN_IN_PRODUCTION: DEV_LOGIN_OVERRIDE }));
    assert.equal(c.authMode, "dev");
  });

  it("oidc 는 운영 환경에서 그대로 시작하고, AUTH_MODE 를 적지 않으면 oidc 다", () => {
    assert.equal(loadConfig(testEnv({ ...oidc, NODE_ENV: "production", VERCEL_ENV: "production" })).authMode, "oidc");
    const env: Record<string, string | undefined> = testEnv({ ...oidc, NODE_ENV: "production" });
    delete env.AUTH_MODE;
    assert.equal(loadConfig(env).authMode, "oidc");
  });

  it("운영 환경에서는 JWKS 주소가 https 여야 한다", () => {
    assert.throws(() => loadConfig(testEnv({ ...oidc, OIDC_JWKS_URL: "http://idp.example.test/jwks", NODE_ENV: "production" })), /OIDC_JWKS_URL/);
    assert.equal(loadConfig(testEnv({ ...oidc, OIDC_JWKS_URL: "http://127.0.0.1:9/jwks" })).oidc?.jwksUrl, "http://127.0.0.1:9/jwks");
  });
});
