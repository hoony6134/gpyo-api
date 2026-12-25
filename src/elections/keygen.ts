// 문턱 방식(t-of-n)의 키 생성 절차 기록을 다루는 도구 (gpyo-crypto 의 KeygenJson, PROTOCOL.md 9절).
// 기록의 확인은 모두 gpyo-crypto 가 한다. 여기서는 저장한 기록을 정해진 모양으로 내보내고, 진행 상태를 읽을 뿐이다.
import { randomBytes } from "node:crypto";
import {
  dkgNew, dkgStatus, electionPublicKey, type ComplaintRecord, type DkgStatus, type ElectionJson, type KeygenJson, type ProofJson,
} from "gpyo-crypto";

/** 문턱 방식에서 t 의 아래 한도. t = 1 이면 위원 누구든 혼자 표를 열 수 있어 받지 않는다 (PROTOCOL.md 10.1절). */
export const MIN_THRESHOLD = 2;
export const MAX_TRUSTEES = 32;

/** 새 절차의 이름. 다시 시작할 때마다 새로 뽑으므로 앞선 절차의 기록은 어느 것도 다시 쓸 수 없다 (9.7절). */
export const newCeremonyName = (): string => `c-${randomBytes(12).toString("hex")}`;

export const newKeygen = (t: number, n: number): KeygenJson => dkgNew(t, n, newCeremonyName());

/** 지금 설정으로 절차를 시작할 수 있는가: 2 ≤ t ≤ n ≤ 32 */
export const canStartKeygen = (t: number | null, n: number): t is number =>
  typeof t === "number" && Number.isInteger(t) && t >= MIN_THRESHOLD && t <= n && n <= MAX_TRUSTEES;

const proof = (p: ProofJson): ProofJson => ({ c: p.c, z: p.z });

/**
 * DB(jsonb)에서 읽으면 항목 순서가 바뀌므로, 밖으로 내보낼 때는 언제나 같은 순서로 다시 만든다.
 * 서명·해시에는 항목 순서가 들어가지 않아(9.1절) 값은 그대로다. 읽은 값을 다시 적으므로 정수도 언제나 소수점 없는 십진수로 나간다.
 */
export function orderedKeygen(k: KeygenJson): KeygenJson {
  return {
    mode: "threshold", t: k.t, n: k.n, ceremony: k.ceremony,
    keys: k.keys.map((r) => (r ? { e: r.e, sig: proof(r.sig) } : null)),
    deals: k.deals.map((r) => (r ? { commitments: [...r.commitments], pok: proof(r.pok), shares: [...r.shares], sig: proof(r.sig) } : null)),
    confirms: k.confirms.map((r) => (r ? { sig: proof(r.sig) } : null)),
    ...(k.complaints ? { complaints: k.complaints.map((c): ComplaintRecord => ({ by: c.by, against: c.against, k: c.k, proof: proof(c.proof) })) } : {}),
  };
}

export const keygenOf = (e: { keygen: unknown }): KeygenJson | null => (e.keygen ? orderedKeygen(e.keygen as KeygenJson) : null);

/** 절차가 어디까지 왔는지. 저장할 때마다 확인한 기록이므로 여기서 예외가 나면 저장된 값이 손상된 것이다. */
export const keygenStatus = (electionId: string, k: KeygenJson): DkgStatus => dkgStatus(electionId, k);

/** 끝난 절차의 선거 공개키 (16진). 위원들이 서로 견주는 값이다 (10.2절). */
export const keygenPublicKey = (electionId: string, k: KeygenJson): string =>
  electionPublicKey({ id: electionId, keygen: k } as ElectionJson);
