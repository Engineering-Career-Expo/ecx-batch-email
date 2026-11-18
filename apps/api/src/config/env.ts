import "dotenv/config";
import { z } from "zod";

export const envSchema = z
  .object({
    // Use the pooled connection string (e.g. Supabase/Neon pooler, port 6543)
    DATABASE_URL: z.string().url(),

    QSTASH_URL: z.string().url().default("https://qstash.upstash.io/v2"),
    QSTASH_TOKEN: z.string().min(1, "QSTASH_TOKEN is required"),
    QSTASH_CURRENT_SIGNING_KEY: z.string().min(1, "QSTASH_CURRENT_SIGNING_KEY is required"),
    QSTASH_NEXT_SIGNING_KEY: z.string().min(1, "QSTASH_NEXT_SIGNING_KEY is required"),

    RESEND_API_KEY: z.string().min(1, "RESEND_API_KEY is required"),
    RESEND_WEBHOOK_SECRET: z.string().min(1, "RESEND_WEBHOOK_SECRET is required"),

    API_SECRET_KEY: z.string().min(32, "API_SECRET_KEY must be at least 32 characters"),

    PORT: z.coerce.number().int().min(1).max(65535).default(4000),

    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

    // Where QStash forwards worker callbacks. Must be publicly reachable in production.
    INTERNAL_API_BASE_URL: z.string().url().optional(),

    DEFAULT_SENDER_NAME: z.string().default("ECX 7.0 Team"),
    DEFAULT_SENDER_EMAIL: z.string().email().default("noreply@ecx.com.ng"),
  })
  .superRefine((val, ctx) => {
    if (val.NODE_ENV === "production") {
      if (!val.INTERNAL_API_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["INTERNAL_API_BASE_URL"],
          message: "INTERNAL_API_BASE_URL is required in production",
        });
      } else if (/localhost|127\.0\.0\.1/.test(val.INTERNAL_API_BASE_URL)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["INTERNAL_API_BASE_URL"],
          message: "INTERNAL_API_BASE_URL cannot point to localhost in production (QStash cannot reach it)",
        });
      }
    }
  })
  .transform((val) => ({
    ...val,
    INTERNAL_API_BASE_URL: val.INTERNAL_API_BASE_URL ?? `http://localhost:${val.PORT}`,
  }));

export type Env = z.infer<typeof envSchema>;

const result = envSchema.safeParse(process.env);

if (!result.success) {
  const details = result.error.issues
    .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
  // Fail fast in every environment: never run with an unvalidated config.
  throw new Error(`Invalid environment configuration:\n${details}`);
}

export const env: Env = result.data;

// Heuristic warning: serverless/workers should use a pooled connection.
if (env.NODE_ENV === "production") {
  const looksPooled = /pooler|pgbouncer|:6543\b/i.test(env.DATABASE_URL);
  if (!looksPooled) {
    console.warn(
      "⚠️  DATABASE_URL does not look like a pooled connection (expected pooler host, pgbouncer, or port 6543)."
    );
  }
}
                                                                    