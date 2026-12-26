// 발급 키의 비밀 지수 d 를 ISSUER_KEK 로 AES-256-GCM 암호화해 보관한다.
// 형식: "v1.<iv>.<tag>.<암호문>" (base64url). AAD 로 선거 id 를 묶어 다른 선거의 행에 옮겨 붙일 수 없게 한다.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_BYTES = 12;
/** 인증 태그는 16바이트만 받는다. 길이를 정해 두지 않으면 Node 는 저장된 문자열의 태그가 4바이트여도 받아들인다(위조 비용 2^32). */
const TAG_BYTES = 16;

const aad = (electionId: string) => Buffer.from(`gpyo/issuer-key|${electionId}`, "utf8");
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export function sealIssuerSecret(kek: Uint8Array, electionId: string, d: bigint): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", kek, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(electionId));
  const hex = d.toString(16);
  const ct = Buffer.concat([cipher.update(Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex")), cipher.final()]);
  return `v1.${b64(iv)}.${b64(cipher.getAuthTag())}.${b64(ct)}`;
}

export function openIssuerSecret(kek: Uint8Array, electionId: string, enc: string): bigint {
  const [v, iv, tag, ct, ...rest] = enc.split(".");
  if (v !== "v1" || !iv || !tag || !ct || rest.length > 0) throw new Error("issuer key format");
  const ivBytes = Buffer.from(iv, "base64url");
  const tagBytes = Buffer.from(tag, "base64url");
  if (ivBytes.length !== IV_BYTES || tagBytes.length !== TAG_BYTES) throw new Error("issuer key format");
  const decipher = createDecipheriv("aes-256-gcm", kek, ivBytes, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(electionId));
  decipher.setAuthTag(tagBytes);
  const d = Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]);
  return BigInt("0x" + d.toString("hex"));
}
