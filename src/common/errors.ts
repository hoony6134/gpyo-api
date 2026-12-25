import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from "@nestjs/common";
import type { Response } from "express";

/** 규약의 오류 본문 `{ code, message }` 를 만드는 예외 */
export class ApiError extends HttpException {
  /** extra 는 본문에 함께 싣는 값이다(예: 삭제를 막는 선거 목록). 개인정보는 넣지 않는다. */
  constructor(status: number, readonly code: string, message: string, readonly extra?: Record<string, unknown>) {
    super({ code, message }, status);
  }
}

export const badRequest = (message = "요청 형식이 올바르지 않습니다.", code = "BAD_REQUEST") => new ApiError(400, code, message);
export const unauthorized = (message = "로그인이 필요합니다.") => new ApiError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "권한이 없습니다.", code = "FORBIDDEN") => new ApiError(403, code, message);
export const notFound = (message = "찾을 수 없습니다.") => new ApiError(404, "NOT_FOUND", message);
export const conflict = (code: string, message: string) => new ApiError(409, code, message);
export const unprocessable = (code: string, message: string) => new ApiError(422, code, message);

const GENERIC: Record<number, [string, string]> = {
  400: ["BAD_REQUEST", "요청 형식이 올바르지 않습니다."],
  401: ["UNAUTHORIZED", "로그인이 필요합니다."],
  403: ["FORBIDDEN", "권한이 없습니다."],
  404: ["NOT_FOUND", "찾을 수 없습니다."],
  405: ["METHOD_NOT_ALLOWED", "허용되지 않는 메서드입니다."],
  413: ["PAYLOAD_TOO_LARGE", "요청 본문이 너무 큽니다."],
  415: ["UNSUPPORTED_MEDIA_TYPE", "지원하지 않는 본문 형식입니다."],
};

/**
 * 모든 오류를 `{ code, message }` 로 바꾼다.
 * 서버 오류는 종류(클래스 이름과 Prisma 오류 코드)만 표준 오류에 적는다. 요청 본문이나 개인정보는 적지 않는다.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    if (err instanceof ApiError) {
      res.status(err.getStatus()).json({ ...err.extra, code: err.code, message: err.message });
      return;
    }
    if (err instanceof HttpException) {
      const status = err.getStatus();
      const [code, message] =
        GENERIC[status] ?? (status < 500 ? ["REQUEST_REJECTED", "요청을 처리할 수 없습니다."] : ["INTERNAL", "서버 오류가 발생했습니다."]);
      res.status(status).json({ code, message });
      return;
    }
    const name = err instanceof Error ? err.constructor.name : typeof err;
    const prismaCode = typeof (err as { code?: unknown })?.code === "string" ? ` ${(err as { code: string }).code}` : "";
    console.error(`gpyo-api: 처리하지 못한 오류 (${name}${prismaCode})`);
    res.status(500).json({ code: "INTERNAL", message: "서버 오류가 발생했습니다." });
  }
}
