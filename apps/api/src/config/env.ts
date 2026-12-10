import "dotenv/config";
import { z } from "zod";

/**
 * Back-compat: this variable was shipped as INTERNAL_API_BASE_URL, but PRD v2
 * section 7.2 names it APP_BASE_URL ("public HTTPS base URL QStash calls back
 * to"). Accept the old name so an existing local .env keeps working, and warn.
 */
if (!process.env.APP_BASE_URL && process.env.INTERNAL_API_BASE_URL) {
  process.env.APP_BASE_URL = process.env.INTERNAL_API_BASE_URL;
  console.warn("⚠️  INTERNAL_API_BASE_URL is deprecated; rename it to APP_BASE_URL (PRD v2 s7.2).");
}

const stripTrailingSlashes = (value: string) => value.replace(/\/+$/, "");

export const envSchema = z
  .object({
    // Use the pooled connection string (e.g. Supabase/Neon pooler, port 6543)
    DATABASE_URL: z.string().url(),

    QSTASH_URL: z.string().url().default("https://qstash.upstash.io/v2"),
    QSTASH_TOKEN: z.string().min(1, "QSTASH_TOKEN is required"),
    QSTASH_CURRENT_SIGNING_KEY: z.string().min(1, "QSTASH_CURRENT_SIGNING_KEY is required"),
    QSTASH_NEXT_SIGNING_KEY: z.string().min(1, "QSTASH_NEXT_SIGNING_KEY is required"),

    RESEND_API_KEY: z.string().min(1, "RESEND_API_KEY is required"),
    // Svix secrets are base64, optionally prefixed with "whsec_". The SDK
    // base64-decodes this when the Webhook is constructed at import time, and
    // a non-base64 value fails there with "Base64Coder: incorrect characters",
    // which says nothing about which variable is wrong. Catch it here instead.
    RESEND_WEBHOOK_SECRET: z
      .string()
      .min(1, "RESEND_WEBHOOK_SECRET is required")
      .refine(
        (value) => /^[A-Za-z0-9+/]+={0,2}$/.test(value.replace(/^whsec_/, "")),
        "RESEND_WEBHOOK_SECRET must be base64, optionally prefixed with whsec_ (copy it from the Resend dashboard)"
      ),

    /**
     * "mock" swaps the batch sender for the in-memory MockBatchEmailSender, so
     * no email leaves the machine. Defaults to mock so a local run can never
     * mail real recipients; production must set "resend" explicitly.
     */
    EMAIL_PROVIDER: z.enum(["resend", "mock"]).default("mock"),

    // Signs dashboard bearer tokens. Per-user revocation is users.token_version.
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    JWT_TTL: z.string().min(1).default("8h"),

    // Signs one-click unsubscribe links. Those tokens never expire, so rotating
    // this secret is the only way to invalidate previously mailed links.
    UNSUBSCRIBE_TOKEN_SECRET: z.string().min(32, "UNSUBSCRIBE_TOKEN_SECRET must be at least 32 characters"),

    // Public API rate limiting. Optional in dev (in-memory fallback is used),
    // required in production because in-memory counters are per-instance.
    UPSTASH_REDIS_REST_URL: z.string().url().optional(),
    UPSTASH_REDIS_REST_TOKEN: z.string().min(1).optional(),

    PORT: z.coerce.number().int().min(1).max(65535).default(4000),

    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

    /**
     * Public base URL QStash calls back to. The publisher and the signature
     * verifier MUST build URLs from this same value: QStash signs the full URL,
     * so one character of drift fails every delivery with a 401.
     */
    APP_BASE_URL: z.string().url().optional(),

    // Comma-separated browser origins allowed to call the API (CORS).
    WEB_ORIGINS: z.string().default("http://localhost:5173"),

    DEFAULT_SENDER_NAME: z.string().default("ECX 7.0 Team"),
    DEFAULT_SENDER_EMAIL: z.string().email().default("noreply@ecx.com.ng"),
  })
  .superRefine((val, ctx) => {
    if (val.NODE_ENV !== "production") return;

    if (val.EMAIL_PROVIDER !== "resend") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_PROVIDER"],
        message: "EMAIL_PROVIDER must be \"resend\" in production (mock mode sends nothing)",
      });
    }

    if (!val.APP_BASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_BASE_URL"],
        message: "APP_BASE_URL is required in production",
      });
    } else if (/localhost|127\.0\.0\.1/.test(val.APP_BASE_URL)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_BASE_URL"],
        message: "APP_BASE_URL cannot point to localhost in production (QStash cannot reach it)",
      });
    } else if (!val.APP_BASE_URL.startsWith("https://")) {
      // QStash signs the exact URL it was given. If it was registered as https
      // and we verify against http, the signature check fails silently.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_BASE_URL"],
        message: "APP_BASE_URL must use https:// in production",
      });
    }

    if (!val.UPSTASH_REDIS_REST_URL || !val.UPSTASH_REDIS_REST_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["UPSTASH_REDIS_REST_URL"],
        message:
          "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required in production " +
          "(in-memory rate limiting is per-instance and therefore incorrect on serverless)",
      });
    }
  })
  .transform((val) => ({
    ...val,
    // A base URL pasted from a dashboard often ends in "/", which would produce
    // "https://host//internal/jobs/send-chunk" and fail the signature URL match.
    APP_BASE_URL: stripTrailingSlashes(val.APP_BASE_URL ?? `http://localhost:${val.PORT}`),
    WEB_ORIGINS: val.WEB_ORIGINS.split(",")
      .map((origin) => stripTrailingSlashes(origin.trim()))
      .filter(Boolean),
  }));

export type Env = z.infer<typeof envSchema>;

/**
 * dotenv turns a bare `FOO=` into an empty string, which is NOT the same as
 * unset: "" fails .url() and .min(1) instead of falling back to a default or
 * staying optional. Commented-out placeholders in .env.example are the common
 * case, so normalise blank to absent for every variable.
 */
const rawEnv: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).map(([key, value]) => [key, value?.trim() === "" ? undefined : value])
);

const result = envSchema.safeParse(rawEnv);

if (!result.success) {
  const details = result.error.issues
    .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
  // Fail fast in every environment: never run with an unvalidated config.
  throw new Error(`Invalid environment configuration:\n${details}`);
}

export const env: Env = result.data;

export const isProduction = env.NODE_ENV === "production";
export const isTest = env.NODE_ENV === "test";

// Heuristic warning: serverless/workers should use a pooled connection.
if (isProduction) {
  const looksPooled = /pooler|pgbouncer|:6543\b/i.test(env.DATABASE_URL);
  if (!looksPooled) {
    console.warn(
      "⚠️  DATABASE_URL does not look like a pooled connection (expected pooler host, pgbouncer, or port 6543)."
    );
  }
}
