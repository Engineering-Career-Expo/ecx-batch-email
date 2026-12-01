import { randomUUID } from "node:crypto";
import pino, { type Logger } from "pino";
import { env, isProduction, isTest } from "../config/env.js";

/**
 * Structured logging.
 *
 * Three documents (PRD v2 s3.3 step 2, DISPATCH_FLOW s3 step 2, DATABASE_SCHEMA
 * s6) require that every log line produced by apps/api carries `campaignId` and
 * `chunkId`. That is not decoration: the 18-table draft's audit_log and
 * chunk_attempts tables were consolidated away, so structured logs ARE the
 * cross-chunk audit trail. QStash's own logs expire quickly.
 *
 * Use childLogger() at the top of every handler that knows those IDs, then log
 * through it, so the fields cannot be forgotten on an individual line.
 */
export const logger: Logger = pino({
  level: process.env.LOG_LEVEL ?? (isTest ? "silent" : isProduction ? "info" : "debug"),
  base: { env: env.NODE_ENV },
  // PRD v2 s9.3 (data minimization): recipient data is personal data.
  // These paths are replaced with [Redacted] rather than removed.
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "*.password",
      "*.passwordHash",
      "*.email",
      "email",
      "token",
      "*.token",
    ],
    censor: "[Redacted]",
  },
  // Pretty output locally; raw JSON lines in production and CI.
  transport: isProduction || isTest ? undefined : { target: "pino-pretty", options: { colorize: true } },
});

export interface CorrelationIds {
  requestId?: string;
  campaignId?: string;
  chunkId?: string;
}

/** A logger that stamps correlation IDs onto every line it writes. */
export function childLogger(ids: CorrelationIds): Logger {
  return logger.child(ids);
}

export const newRequestId = (): string => randomUUID();
