import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { openIssuerSecret, sealIssuerSecret } from "../src/elections/issuer-key.js";

describe("발급 키 보관 (AES-256-GCM)", () => {
  const kek = randomBytes(32);
  const id = "cmtestelection0000000000";
  const d = BigInt("0x" + randomBytes(256).toString("hex"));
  const enc = sealIssuerSecret(kek, id, d);
  const [v, iv, tag, ct] = enc.split(".");
  const cut = (s: string, n: number) => Buffer.from(s, "base64url").subarray(0, n).toString("base64url");

  it("넣은 값을 그대로 꺼낸다", () => {
    assert.equal(openIssuerSecret(kek, id, enc), d);
    assert.deepEqual([Buffer.from(iv, "base64url").length, Buffer.from(tag, "base64url").length], [12, 16]);
  });

  it("짧게 자른 인증 태그는 받지 않는다", () => {
    for (const n of [4, 8, 12, 15]) assert.throws(() => openIssuerSecret(kek, id, [v, iv, cut(tag, n), ct].join(".")), /issuer key format/, `${n}바이트`);
  });

  it("길이가 다른 IV, 덧붙은 조각, 고친 암호문, 다른 선거의 행은 받지 않는다", () => {
    assert.throws(() => openIssuerSecret(kek, id, [v, cut(iv, 8), tag, ct].join(".")), /issuer key format/);
    assert.throws(() => openIssuerSecret(kek, id, enc + ".AAAA"), /issuer key format/);
    const flipped = Buffer.from(ct, "base64url");
    flipped[0] ^= 1;
    assert.throws(() => openIssuerSecret(kek, id, [v, iv, tag, flipped.toString("base64url")].join(".")));
    assert.throws(() => openIssuerSecret(kek, "other-election", enc));
  });
});
