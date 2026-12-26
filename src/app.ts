import "reflect-metadata";
import { type INestApplication, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { AppModule } from "./app.module.js";
import { AppConfig } from "./common/config.js";
import { ApiExceptionFilter, badRequest } from "./common/errors.js";

/** 접두, CORS, 입력 검증, 오류 형식, OpenAPI 문서. 시험에서도 같은 설정을 쓰도록 따로 둔다. */
export function configureApp(app: INestApplication): void {
  const config = app.get(AppConfig);
  const http = app as NestExpressApplication;
  http.disable("x-powered-by");
  http.useBodyParser("json", { limit: "2mb" });
  app.setGlobalPrefix("v1");
  // 쿠키를 쓰지 않으므로 credentials 는 끈다. 허용 출처는 WEB_ORIGIN 뿐이다.
  app.enableCors({
    origin: config.webOrigins.length ? config.webOrigins : false,
    credentials: false,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
    maxAge: 600,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: () => badRequest("요청 값이 올바르지 않습니다.", "VALIDATION_FAILED"),
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());

  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().setTitle("gpyo-api").setDescription("전자투표시스템 — 인증·명부·선거·권한·투표권 발급").setVersion("0.1.0").addBearerAuth().build(),
  );
  // 웹 앱이 이 문서로 타입을 만든다: GET /v1/docs-json
  SwaggerModule.setup("v1/docs", app, doc, { jsonDocumentUrl: "v1/docs-json", ui: false });
}

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ["error", "warn"] });
  configureApp(app);
  return app;
}
