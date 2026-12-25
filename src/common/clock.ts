import { Injectable } from "@nestjs/common";

/** 현재 시각. 선거 상태가 시각으로 정해지므로 시험에서 바꿔 끼울 수 있게 따로 둔다. */
@Injectable()
export class Clock {
  now(): Date {
    return new Date();
  }
}
