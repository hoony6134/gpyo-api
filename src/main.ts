import { createApp } from "./app.js";
import { AppConfig } from "./common/config.js";

const app = await createApp();
const port = app.get(AppConfig).port;
await app.listen(port);
console.log(`gpyo-api: http://localhost:${port}/v1`);
