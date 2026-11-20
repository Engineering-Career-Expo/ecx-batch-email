import { defineConfig } from "drizzle-kit";
import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// This package is ESM ("type": "module"), so __dirname does not exist.
// The env file lives beside this config, at apps/api/.env — not at the repo root.
const here = dirname(fileURLToPath(import.meta.url));
loadEnv({ path: resolve(here, ".env") });

// `generate` only reads schema.ts and never connects, so it must keep working
// without a .env. `migrate` and `push` do connect and will fail loudly below.
const url =
  process.env.DATABASE_URL ??
  "postgresql://unset:unset@localhost:5432/unset?__drizzle_kit_missing_database_url=1";

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "postgresql",
  dbCredentials: { url },
});
