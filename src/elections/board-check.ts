// 게시판 전체 검증을 여러 요청에 나눠서 하기 위한 도구.
// 확인하는 내용과 순서는 gpyo-crypto 의 verifyBoard 와 같다(투표권 서명 → revision 규칙 → 표의 증명 → 검증 코드 → 체인).
// 다른 점은 중간에 멈췄다가 이어서 할 수 있다는 것뿐이다: 어디까지 확인했는지와 그때까지 합친 암호문을 돌려준다.
// 표가 많으면 한 번의 요청(서버리스 함수의 실행 시간 상한) 안에 모든 표의 증명을 확인할 수 없기 때문이다.
import {
  chainNext, checkBallot, checkToken, contestShape, electionKey, genesisOf, parseBallot, receiptOf, ristretto, scheme, tallyFromAggregate,
  type BoardJson, type Ct, type EntryJson, type RistrettoPoint,
} from "gpyo-crypto";
import { sha256Hex } from "../common/canonical.js";

const S = scheme(ristretto);
type Agg = Ct<RistrettoPoint>[][];

/** 저장해 두는 중간 상태 */
export type CheckState = {
  /** 앞에서부터 검증을 마친 기록 수 */
  verified: number;
  /** 검증을 마친 기록들의 누적 해시 */
  digest: string;
  /** 그때까지 합친 암호문 [문항][칸][a, b] (16진) */
  aggregate: string[][][];
};

const hex = (p: RistrettoPoint) => Buffer.from(ristretto.enc(p)).toString("hex");
const point = (s: string) => ristretto.dec(Uint8Array.from(Buffer.from(s, "hex")));
const digestStart = (id: string) => sha256Hex(`gpyo-api/tally-progress|${id}`);
/** 표 문자열은 길어서 해시(검증 코드를 다시 계산한 값)로 넣는다. 서명은 체인에 들어 있지 않으므로 여기서 함께 묶는다. */
const digestNext = (prev: string, en: EntryJson) => sha256Hex(`${prev}|${en.token}|${en.signature}|${en.revision}|${receiptOf(en.ballot)}|${en.chainHash}`);

const emptyAgg = (board: BoardJson): Agg =>
  board.election.contests.map((c) => Array.from({ length: contestShape(c).cells }, () => ({ a: ristretto.id, b: ristretto.id })));

function loadAgg(board: BoardJson, saved: string[][][]): Agg {
  const empty = emptyAgg(board);
  if (!Array.isArray(saved) || saved.length !== empty.length) throw new Error("저장된 합계의 모양");
  return empty.map((row, k) => {
    if (!Array.isArray(saved[k]) || saved[k].length !== row.length) throw new Error("저장된 합계의 모양");
    return saved[k].map(([a, b]) => ({ a: point(a), b: point(b) }));
  });
}

export type CheckResult =
  | { done: false; state: CheckState; total: number }
  /** counts 는 [문항][칸] 득표, counted 는 집계에 들어간 표 수(토큰마다 마지막 표) */
  | { done: true; counts: number[][]; counted: number; total: number };

/**
 * 게시판 검증을 `saved` 에서 이어서 한다. `expired()` 가 참이 되면 멈추고 그때까지의 상태를 돌려준다
 * (한 번 부를 때마다 적어도 기록 하나는 나아간다). 틀린 곳이 있으면 예외를 던진다.
 * 저장된 상태가 이 게시판의 앞부분과 맞지 않으면 버리고 처음부터 다시 한다.
 */
export function resumeBoardCheck(board: BoardJson, saved: CheckState | null, expired: () => boolean): CheckResult {
  if (board.format !== "gpyo-board/v1") throw new Error("형식");
  const e = board.election, entries = board.entries, total = entries.length;
  const { h } = electionKey(e);

  // 토큰마다 지금까지 본 마지막 기록의 위치와 revision.
  // 합친 암호문은 언제나 "지금까지 검증한 기록들 가운데 토큰마다 마지막 표"의 합이다: 고쳐 낸 표가 오면 앞의 표를 빼고 새 표를 더한다.
  // 그래서 중간 상태가 아직 검증하지 않은 뒷부분에 기대지 않는다.
  const revs = new Map<string, number>(), at = new Map<string, number>();

  // 이미 검증한 앞부분: 그대로인지만 해시로 확인하고, revision 과 체인의 현재 값을 다시 만든다.
  let i = 0, prev = genesisOf(e), digest = digestStart(e.id), agg = emptyAgg(board);
  if (saved && Number.isInteger(saved.verified) && saved.verified > 0 && saved.verified <= total) {
    try {
      let d = digest;
      for (let j = 0; j < saved.verified; j++) d = digestNext(d, entries[j]);
      if (d === saved.digest) {
        agg = loadAgg(board, saved.aggregate);
        for (let j = 0; j < saved.verified; j++) { revs.set(entries[j].token, entries[j].revision); at.set(entries[j].token, j); }
        i = saved.verified; digest = d; prev = entries[i - 1].chainHash;
      }
    } catch {
      /* 저장된 상태를 쓸 수 없으면 처음부터 다시 한다 */
    }
  }

  const start = i;
  for (; i < total; i++) {
    if (i > start && expired()) break;
    const en = entries[i];
    if (!checkToken(e, en.token, en.signature)) throw new Error(`기록 ${i}: 투표권 서명`);
    const seen = revs.get(en.token);
    if (!Number.isInteger(en.revision) || en.revision !== (seen === undefined ? 0 : seen + 1)) throw new Error(`기록 ${i}: 투표권 중복 또는 revision 오류`);
    if (seen !== undefined && !e.allowRevote) throw new Error(`기록 ${i}: 재투표가 허용되지 않은 선거`);
    const bs = checkBallot(e, h, en.token, en.ballot);
    if (receiptOf(en.ballot) !== en.receipt) throw new Error(`기록 ${i}: 검증 코드`);
    prev = chainNext(prev, en.token, en.revision, en.receipt);
    if (prev !== en.chainHash) throw new Error(`기록 ${i}: 체인`);
    if (seen !== undefined) {
      const old = parseBallot(e, entries[at.get(en.token)!].ballot); // 이미 검증한 표
      agg = agg.map((row, k) => row.map((ct, o) => S.addCt(ct, { a: ristretto.inv(old[k].cts[o].a), b: ristretto.inv(old[k].cts[o].b) })));
    }
    agg = agg.map((row, k) => row.map((ct, o) => S.addCt(ct, bs[k].cts[o])));
    revs.set(en.token, en.revision); at.set(en.token, i);
    digest = digestNext(digest, en);
  }

  if (i < total) {
    return { done: false, total, state: { verified: i, digest, aggregate: agg.map((row) => row.map((ct) => [hex(ct.a), hex(ct.b)])) } };
  }
  if (!board.tally) throw new Error("아직 개표되지 않았습니다");
  const counted = revs.size;
  // 문턱 방식의 결과에는 조각을 낸 위원 번호(tally.trustees)가 있다. 전원 방식에는 없어야 하고, 있으면 여기서 거부된다.
  const counts = tallyFromAggregate(e, agg, board.tally.decryptions, counted, board.tally.trustees);
  if (JSON.stringify(counts) !== JSON.stringify(board.tally.counts)) throw new Error("발표된 결과와 다시 계산한 결과가 다릅니다");
  return { done: true, counts, counted, total };
}
