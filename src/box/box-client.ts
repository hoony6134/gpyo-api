import { Injectable } from "@nestjs/common";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { BoardJson, ElectionJson } from "gpyo-crypto";
import { AppConfig } from "../common/config.js";
import { ApiError } from "../common/errors.js";

/** holdDecryptions: 개표 기준이 있는 선거는 gpyo-api 가 기준 충족을 확인해 풀어 줄 때까지 복호화 제출을 받지 않는다 (처음 등록할 때만 본다) */
export type BoxRegistration = { election: ElectionJson; opensAt: string; closesAt: string; holdDecryptions?: boolean };
export type BoxHead = {
  status: string;
  count: number;
  chainHash: string;
  /** 부분 복호화를 낸 위원 번호와 개표에 필요한 수 (전원 방식은 위원 수, 문턱 방식은 t) */
  decryptions: { submitted: number[]; required: number };
};

/** 투표함(gpyo-box)에 대한 호출. 시험에서는 프로세스 안의 가짜로 바꿔 끼운다. */
export abstract class BoxClient {
  /** PUT /internal/elections/:id — 등록·갱신 (서명 필요) */
  abstract registerElection(id: string, body: BoxRegistration): Promise<void>;
  /** POST /internal/elections/:id/release — 개표 기준을 충족했으니 복호화 제출을 받아도 된다 (서명 필요) */
  abstract releaseDecryptions(id: string): Promise<void>;
  /** POST /internal/elections/:id/seal — 미개표 종결·취소. 표와 복호화를 더 받지 않는다 (서명 필요) */
  abstract seal(id: string): Promise<void>;
  /** GET /v1/elections/:id — 표 수, 체인 머리, 복호화를 낸 위원. 투표함에 선거가 없으면 null */
  abstract getHead(id: string): Promise<BoxHead | null>;
  /** GET /v1/elections/:id/board?from= — 쪽으로 나눠 받아 이어 붙인 게시판 전체 */
  abstract getBoard(id: string): Promise<BoardJson>;
}

/** 서명 대상(v1, 예전 형식): `<메서드> <경로>\n<본문 그대로>`. BOX_ID 를 넣지 않았을 때만 쓴다 */
export const signedMessage = (method: string, path: string, rawBody: string): Uint8Array =>
  new TextEncoder().encode(`${method.toUpperCase()} ${path}\n${rawBody}`);

export const signRequest = (key: Uint8Array, method: string, path: string, rawBody: string): string =>
  Buffer.from(ed25519.sign(signedMessage(method, path, rawBody), key)).toString("hex");

/**
 * 서명 대상 v2: 받는 투표함(aud), 보낸 시각(ms), 순번까지 넣는다. v1 은 같은 요청이면 언제나 같은 서명이라
 * 한 번 본 요청을 나중에, 또는 같은 키를 믿는 다른 투표함에 그대로 다시 보낼 수 있었다.
 * 다섯 줄(각 줄 끝은 \n) 뒤에 본문을 그대로 붙인다. 투표함(gpyo-box)의 검증과 한 글자도 다르면 안 된다.
 */
export const signedMessageV2 = (aud: string, method: string, path: string, timestamp: string, seq: string, rawBody: string): Uint8Array =>
  new TextEncoder().encode(`gpyo-internal/v2\n${aud}\n${method.toUpperCase()} ${path}\n${timestamp}\n${seq}\n${rawBody}`);

export const signRequestV2 = (key: Uint8Array, aud: string, method: string, path: string, timestamp: string, seq: string, rawBody: string): string =>
  Buffer.from(ed25519.sign(signedMessageV2(aud, method, path, timestamp, seq, rawBody), key)).toString("hex");

/** 순번이 뒤처졌다는 답을 받았을 때 새로 서명해 다시 보내는 횟수 */
const STALE_RETRIES = 2;

const unavailable = () => new ApiError(502, "BOX_UNAVAILABLE", "투표함 서비스에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");

@Injectable()
export class HttpBoxClient extends BoxClient {
  constructor(private readonly config: AppConfig) {
    super();
  }

  /** 이 프로세스가 마지막으로 쓴 순번. 같은 밀리초에 두 번 보내도 순번이 늘게 한다 */
  private lastSeq = 0;

  /**
   * 내부 호출의 서명 헤더. BOX_ID 가 있으면 v2(받는 곳·시각·순번까지 서명), 없으면 예전 형식이다.
   * 순번은 보내는 시각(ms)을 바탕으로 한다: 저장해 둔 상태가 없어도, DB 를 되돌려도 뒤로 가지 않는다.
   * 다른 인스턴스가 더 큰 순번을 먼저 썼으면 투표함이 알려 준 값(after)보다 큰 순번으로 새로 서명한다.
   */
  private signature(method: string, path: string, raw: string, after: number): Record<string, string> {
    const aud = this.config.boxId;
    if (!aud) return { "x-gpyo-signature": signRequest(this.config.boxSigningKey, method, path, raw) };
    const now = Date.now();
    const seq = (this.lastSeq = Math.max(now, this.lastSeq + 1, after + 1));
    const timestamp = String(now);
    return {
      "x-gpyo-timestamp": timestamp, "x-gpyo-seq": String(seq),
      "x-gpyo-signature": signRequestV2(this.config.boxSigningKey, aud, method, path, timestamp, String(seq), raw),
    };
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const internal = path.startsWith("/internal/");
    let after = 0;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      // 다시 보낼 때는 같은 서명을 쓰지 않는다: 새 시각과 순번으로 새로 서명한다
      if (internal) Object.assign(headers, this.signature(method, path, raw, after));
      let res: Response;
      try {
        res = await fetch(this.config.boxUrl + path, {
          method,
          headers,
          body: body === undefined ? undefined : raw,
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        throw unavailable();
      }
      if (internal && this.config.boxId && res.status === 409 && attempt < STALE_RETRIES) {
        const last = Number(res.headers.get("x-gpyo-seq"));
        const code = await res.clone().json().then((j) => (j as { code?: unknown } | null)?.code, () => null);
        if (code === "STALE_SEQUENCE" && Number.isSafeInteger(last) && last > 0) {
          after = last;
          continue;
        }
      }
      return res;
    }
  }

  /** 투표함이 거절했으면 그 코드를 붙여 502 로 알린다 */
  private async expectOk(res: Response, what: string): Promise<void> {
    if (res.ok) return;
    const code = await res.json().then((j) => {
      const c = (j as { code?: unknown } | null)?.code;
      return typeof c === "string" && /^[A-Z_]{1,40}$/.test(c) ? c : "";
    }, () => "");
    throw new ApiError(502, "BOX_REJECTED", `투표함이 ${what} 받지 않았습니다${code ? ` (${code})` : ""}.`);
  }

  async registerElection(id: string, body: BoxRegistration): Promise<void> {
    await this.expectOk(await this.call("PUT", `/internal/elections/${encodeURIComponent(id)}`, body), "선거 등록을");
  }

  async releaseDecryptions(id: string): Promise<void> {
    await this.expectOk(await this.call("POST", `/internal/elections/${encodeURIComponent(id)}/release`), "개표 요청을");
  }

  async seal(id: string): Promise<void> {
    await this.expectOk(await this.call("POST", `/internal/elections/${encodeURIComponent(id)}/seal`), "종결 요청을");
  }

  async getHead(id: string): Promise<BoxHead | null> {
    const res = await this.call("GET", `/v1/elections/${encodeURIComponent(id)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw unavailable();
    const j = (await res.json()) as {
      status?: unknown;
      head?: { count?: unknown; chainHash?: unknown };
      decryptions?: { submitted?: unknown; required?: unknown };
    };
    if (typeof j?.head?.count !== "number" || typeof j.head.chainHash !== "string") throw unavailable();
    const d = j.decryptions;
    if (!Array.isArray(d?.submitted) || !d.submitted.every((i) => Number.isInteger(i)) || typeof d.required !== "number") throw unavailable();
    return {
      status: String(j.status ?? ""), count: j.head.count, chainHash: j.head.chainHash,
      decryptions: { submitted: d.submitted as number[], required: d.required },
    };
  }

  /**
   * 게시판을 쪽으로 나눠 받아 이어 붙인다. 표가 많으면 전체가 한 응답(서버리스 함수의 4.5 MB 상한)에 들어가지 않는다.
   * 이어 붙인 결과가 맞는지는 개표할 때 체인으로 확인한다.
   */
  async getBoard(id: string): Promise<BoardJson> {
    const entries: BoardJson["entries"] = [];
    let from: number | null = 0, last: BoardJson | null = null;
    for (let pages = 0; from !== null; pages++) {
      if (pages > 10_000) throw unavailable();
      const res: Response = await this.call("GET", `/v1/elections/${encodeURIComponent(id)}/board?from=${from}`);
      if (!res.ok) throw unavailable();
      const j = (await res.json()) as BoardJson & { page?: { next?: unknown } };
      if (!Array.isArray(j?.entries)) throw unavailable();
      const next: unknown = j.page?.next ?? null;
      // 다음 쪽은 지금 받은 기록 바로 뒤에서 시작해야 한다. 아니면 쪽이 겹치거나 빠진 것이다.
      if (next !== null && (j.entries.length === 0 || next !== from + j.entries.length)) throw unavailable();
      entries.push(...j.entries);
      last = j;
      from = next as number | null;
    }
    return { format: last!.format, election: last!.election, entries, tally: last!.tally ?? null };
  }
}
