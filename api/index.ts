// Vercel 함수 진입점. 빌드(`npm run build`)가 만든 dist 를 그대로 쓴다:
// 데코레이터 메타데이터가 필요하므로 Vercel 의 자체 변환에 맡기지 않는다.
// @ts-expect-error -- dist 는 빌드 산출물이라 타입 선언이 없다
export { default } from "../dist/serverless.js";
