import { Injectable } from "@nestjs/common";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { BoardJson, ElectionJson } from "gpyo-crypto";
import { AppConfig } from "../common/config.js";
import { ApiError } from "../common/errors.js";

export type BoxRegistration = { election: ElectionJson; opensAt: string; closesAt: string };
export type BoxHead = {
  status: string;
  count: number;
  chainHash: string;
  /** 부분 복호화를 낸 위원 번호와 필요한 수 */
  decryptions: { submitted: number[]; required: number };
};

/** 투표함(gpyo-box)에 대한 호출. 시험에서는 프로세스 안의 가짜로 바꿔 끼운다. */
export abstract class BoxClient {
  /** PUT /internal/elections/:id — 등록·갱신 (서명 필요) */
  abstract registerElection(id: string, body: BoxRegistration): Promise<void>;
  /** GET /v1/elections/:id — 표 수, 체인 머리, 복호화를 낸 위원. 투표함에 선거가 없으면 null */
  abstract getHead(id: string): Promise<BoxHead | null>;
  /** GET /v1/elections/:id/board */
  abstract getBoard(id: string): Promise<BoardJson>;
}

/** 서명 대상: `<메서드> <경로>\n<본문 그대로>` */
export const signedMessage = (method: string, path: string, rawBody: string): Uint8Array =>
  new TextEncoder().encode(`${method.toUpperCase()} ${path}\n${rawBody}`);

export const signRequest = (key: Uint8Array, method: string, path: string, rawBody: string): string =>
  Buffer.from(ed25519.sign(signedMessage(method, path, rawBody), key)).toString("hex");

const unavailable = () => new ApiError(502, "BOX_UNAVAILABLE", "투표함 서비스에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");

@Injectable()
export class HttpBoxClient extends BoxClient {
  constructor(private readonly config: AppConfig) {
    super();
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (path.startsWith("/internal/")) headers["x-gpyo-signature"] = signRequest(this.config.boxSigningKey, method, path, raw);
    try {
      return await fetch(this.config.boxUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : raw,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw unavailable();
    }
  }

  async registerElection(id: string, body: BoxRegistration): Promise<void> {
    const res = await this.call("PUT", `/internal/elections/${encodeURIComponent(id)}`, body);
    if (!res.ok) {
      const code = await res.json().then((j) => {
        const c = (j as { code?: unknown } | null)?.code;
        return typeof c === "string" && /^[A-Z_]{1,40}$/.test(c) ? c : "";
      }, () => "");
      throw new ApiError(502, "BOX_REJECTED", `투표함이 선거 등록을 받지 않았습니다${code ? ` (${code})` : ""}.`);
    }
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

  async getBoard(id: string): Promise<BoardJson> {
    const res = await this.call("GET", `/v1/elections/${encodeURIComponent(id)}/board`);
    if (!res.ok) throw unavailable();
    return (await res.json()) as BoardJson;
  }
}
