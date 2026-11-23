import { createApp } from "./api/app.js";
import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";

const app = createApp();

app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, baseUrl: env.APP_BASE_URL }, "ECX Batch Email API listening");
});
