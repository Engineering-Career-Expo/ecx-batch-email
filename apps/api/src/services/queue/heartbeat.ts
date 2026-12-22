import { Redis } from "@upstash/redis";
import { WATCHDOG_CONFIG } from "../../config/constants.js";
import { env } from "../../config/env.js";
import { logger } from "../../lib/logger.js";

/**
 * Watchdog heartbeats: how the hourly sweep tells a live chain from a dead one
 * without a schema change. Each run writes {epoch, run, at} under one key per
 * campaign; the sweep reads them back.
 *
 * Kept beyond the staleness window (HEARTBEAT_TTL_SECONDS) on purpose: the
 * sweep needs the LAST run number of a dead chain, so it can re-arm the run
 * the chain would have armed next. If the chain was only slow, both arm the
 * same dedup ID and QStash keeps one.
 */

export interface Heartbeat {
  epoch: number;
  run: number;
  /** Epoch ms when the run started. */
  at: number;
}

export interface WatchdogHeartbeat {
  readonly kind: "upstash" | "memory";
  beat(campaignId: string, beat: Heartbeat): Promise<void>;
  /** The last beat of each campaign that has one. */
  read(campaignIds: readonly string[]): Promise<Map<string, Heartbeat>>;
}

export const heartbeatKey = (campaignId: string) => `ecx:wd:${campaignId}`;

/** Keys per MGET, so a long list of SENDING campaigns is never one huge request. */
const READ_BATCH = 100;

function asHeartbeat(value: unknown): Heartbeat | null {
  // @upstash/redis deserializes JSON it stored; tolerate a raw string as well.
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  const b = v as Partial<Heartbeat> | null;
  if (!b || !Number.isSafeInteger(b.epoch) || !Number.isSafeInteger(b.run) || typeof b.at !== "number") return null;
  return { epoch: b.epoch!, run: b.run!, at: b.at };
}

/** The slice of @upstash/redis used here; tests substitute a fake. */
export interface HeartbeatRedis {
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
  mget(...keys: string[]): Promise<unknown[]>;
}

export function upstashHeartbeat(redis: HeartbeatRedis): WatchdogHeartbeat {
  return {
    kind: "upstash",
    async beat(campaignId, beat) {
      await redis.set(heartbeatKey(campaignId), JSON.stringify(beat), { ex: WATCHDOG_CONFIG.HEARTBEAT_TTL_SECONDS });
    },
    async read(campaignIds) {
      const beats = new Map<string, Heartbeat>();
      for (let start = 0; start < campaignIds.length; start += READ_BATCH) {
        const slice = campaignIds.slice(start, start + READ_BATCH);
        const values = await redis.mget(...slice.map(heartbeatKey));
        slice.forEach((id, i) => {
          const beat = asHeartbeat(values[i]);
          if (beat) beats.set(id, beat);
        });
      }
      return beats;
    },
  };
}

/**
 * Per process. Correct only while the watchdog and the sweep run in the same
 * process, i.e. local development and tests. Never production: on serverless
 * every instance would have its own map and the sweep would see dead chains
 * everywhere (harmless, thanks to dedup, but noisy).
 */
export function memoryHeartbeat(now: () => number = Date.now): WatchdogHeartbeat {
  const beats = new Map<string, { beat: Heartbeat; expiresAt: number }>();
  return {
    kind: "memory",
    async beat(campaignId, beat) {
      beats.set(campaignId, { beat, expiresAt: now() + WATCHDOG_CONFIG.HEARTBEAT_TTL_SECONDS * 1000 });
    },
    async read(campaignIds) {
      const out = new Map<string, Heartbeat>();
      for (const id of campaignIds) {
        const entry = beats.get(id);
        if (entry && entry.expiresAt > now()) out.set(id, entry.beat);
      }
      return out;
    },
  };
}

let shared: WatchdogHeartbeat | undefined;

/**
 * One store per process, shared by the watchdog and the sweep (which matters
 * for the memory store). Upstash when configured, which env.ts requires in
 * production.
 */
export function defaultWatchdogHeartbeat(): WatchdogHeartbeat {
  if (shared) return shared;
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    shared = upstashHeartbeat(new Redis({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN }));
  } else {
    logger.warn("Upstash Redis is not configured; watchdog heartbeats are in-process only (development)");
    shared = memoryHeartbeat();
  }
  return shared;
}
