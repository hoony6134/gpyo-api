// 시험 전용: 부정직한 개표 위원을 흉내 낸다. 서명은 제대로 하되 내용이 틀린 기록을 만든다.
// gpyo-crypto 의 내부 함수를 쓰지 않고 PROTOCOL.md 9절의 유도식을 여기서 다시 적었다.
import { createHash, createHmac, hkdfSync } from "node:crypto";
import { type ComplaintRecord, type DealRecord, type KeygenJson, ristretto as G, scheme } from "gpyo-crypto";

const S = scheme(G), te = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const hexS = (x: bigint) => x.toString(16).padStart(64, "0");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const u32 = (n: number) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
function derive(label: string, ctx: string, secret: string): bigint {
  const h = createHash("sha512");
  for (const p of [te.encode("gpyo/v1/ristretto255"), te.encode(label), te.encode(ctx), unhex(secret)]) h.update(u32(p.length)).update(p);
  return BigInt("0x" + h.digest("hex")) % G.q;
}
const sign = (domain: string, ctx: string, secret: string, x: bigint) => {
  const p = S.proveKnow(domain, te.encode(ctx), x, derive("secret/nonce/" + domain, ctx, secret));
  return { c: hexS(p.c), z: hexS(p.z) };
};
const kctxOf = (id: string, kg: KeygenJson) => `gpyo/dkg|${id}|${kg.t}|${kg.n}|${kg.ceremony}`;
const r1Of = (id: string, kg: KeygenJson) => sha(`${kctxOf(id, kg)}|keys|${kg.keys.map((k) => `${k!.e}:${k!.sig.c}:${k!.sig.z}`).join("|")}`);
const bodyOf = (d: DealRecord) => sha(`${d.commitments.join(",")}|${d.pok.c}|${d.pok.z}|${d.shares.map((x) => x ?? "").join(",")}`);
const r2Of = (id: string, kg: KeygenJson) =>
  sha(`${kctxOf(id, kg)}|${r1Of(id, kg)}|deals|${kg.deals.map((d) => `${bodyOf(d!)}:${d!.sig.c}:${d!.sig.z}`).join("|")}`);
const commKey = (id: string, kg: KeygenJson, secret: string) => derive("secret/dkg-key", kctxOf(id, kg), secret);
const coefficients = (id: string, kg: KeygenJson, secret: string) =>
  Array.from({ length: kg.t }, (_, k) => derive("secret/dkg-coef", `${kctxOf(id, kg)}|${r1Of(id, kg)}|${k}`, secret));

/** 위원 i 가 위원 to 에게 틀린 몫(맞는 값 + 1)을 보내고, 나머지는 정직하게 만든 분배 기록. 인증 태그와 서명은 모두 맞다. */
export function dealWithBadShare(id: string, kg: KeygenJson, i: number, to: number, secret: string, honest: DealRecord): DealRecord {
  const good = S.polyEval(coefficients(id, kg, secret), BigInt(to + 1));
  const k = G.exp(G.dec(unhex(kg.keys[to]!.e)), commKey(id, kg, secret));
  const okm = new Uint8Array(hkdfSync("sha256", G.enc(k), new Uint8Array(0), te.encode(`${kctxOf(id, kg)}|${r1Of(id, kg)}|share|${i}|${to}`), 64));
  const ct = unhex(hexS((good + 1n) % G.q)).map((b, x) => b ^ okm[x]);
  const sealed = hex(ct) + createHmac("sha256", okm.subarray(32)).update(ct).digest("hex");
  const deal = { ...honest, shares: honest.shares.map((x, j) => (j === to ? sealed : x)) };
  const ctx = `${kctxOf(id, kg)}|${r1Of(id, kg)}|deal|${i}|${bodyOf(deal)}`;
  return { ...deal, sig: sign("dkg-deal", ctx, secret, commKey(id, kg, secret)) };
}

/** 위원 by 가 (받은 몫이 맞는데도) 위원 against 를 상대로 내는 불만. 공유 비밀과 그 증명은 진짜다. */
export function falseComplaint(id: string, kg: KeygenJson, by: number, against: number, secret: string): ComplaintRecord {
  const e = commKey(id, kg, secret), Ea = G.dec(unhex(kg.keys[against]!.e)), k = G.exp(Ea, e);
  const ctx = `${kctxOf(id, kg)}|${r2Of(id, kg)}|complaint|${by}|${against}`;
  const p = S.proveEq("dkg-complaint", te.encode(ctx), G.g, Ea, G.exp(G.g, e), k, e, derive("secret/nonce/dkg-complaint", ctx, secret));
  return { by, against, k: hex(G.enc(k)), proof: { c: hexS(p.c), z: hexS(p.z) } };
}
