import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import { AppConfig } from "./config.js";

export type Tx = Prisma.TransactionClient;

type CommitJob = (tx: Tx) => Promise<void>;
/** 트랜잭션마다 "커밋 직전에 할 일". PrismaService.$transaction 의 콜백이 도는 동안에만 들어 있다. */
const beforeCommit = new WeakMap<object, CommitJob[]>();

/**
 * 이 트랜잭션이 커밋되기 직전으로 일을 미룬다: 콜백이 끝난 뒤 같은 트랜잭션 안에서 맡긴 순서대로 실행한다(실패하면 전부 취소된다).
 * PrismaService.$transaction 의 콜백이 받은 tx 가 아니면 미룰 수 없고 false 를 돌려준다.
 * 감사 로그가 쓴다: 덧붙이기는 전역 잠금을 잡으므로 트랜잭션 중간이 아니라 맨 끝에 한다.
 */
export function deferToCommit(tx: Tx, job: CommitJob): boolean {
  const jobs = beforeCommit.get(tx);
  if (!jobs) return false;
  jobs.push(job);
  return true;
}

const withCommitJobs = (fn: (tx: Tx) => Promise<unknown>) => async (tx: Tx): Promise<unknown> => {
  const jobs: CommitJob[] = [];
  beforeCommit.set(tx, jobs);
  try {
    const result = await fn(tx);
    // 일을 하는 동안 새 일이 더 맡겨질 수 있으므로 길이를 매번 다시 본다
    for (let i = 0; i < jobs.length; i++) await jobs[i](tx);
    return result;
  } finally {
    beforeCommit.delete(tx);
  }
};

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(config: AppConfig) {
    super({ datasources: { db: { url: config.databaseUrl } } });
    // 콜백 방식의 트랜잭션에 "커밋 직전에 할 일"(deferToCommit)을 붙인다. 배열 방식은 그대로 둔다.
    const run = this.$transaction.bind(this) as (arg: unknown, options?: unknown) => Promise<unknown>;
    this.$transaction = ((arg: unknown, options?: unknown) =>
      run(typeof arg === "function" ? withCommitJobs(arg as (tx: Tx) => Promise<unknown>) : arg, options)) as PrismaClient["$transaction"];
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/** 유일 제약 위반 (P2002) 인가 */
export const isUniqueViolation = (e: unknown): boolean =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/** 외래 키 위반 (P2003): 가리키던 행이 그 사이에 지워졌다 */
export const isForeignKeyViolation = (e: unknown): boolean =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003";
