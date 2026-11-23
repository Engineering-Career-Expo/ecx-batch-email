import { config as loadEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * src/config/env.ts validates and THROWS at import time. Importing createApp
 * pulls it in transitively, so without a valid config loaded first every
 * integration test would die before its first assertion.
 *
 * override: true so a developer's real .env cannot leak into the test run.
 */
const here = dirname(fileURLToPath(import.meta.url));
loadEnv({ path: resolve(here, ".env.test"), override: true });
