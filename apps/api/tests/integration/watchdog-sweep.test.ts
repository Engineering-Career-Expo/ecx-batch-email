import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/app.js";
import { ROUTES, WATCHDOG_CONFIG } from "../../src/config/constants.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { memoryHeartbeat, type WatchdogHeartbeat } from "../../src/services/queue/heartbeat.js";
import { createControlPlaneFixtures, okPublisher } from "../helpers/control-plane.js";
import { databaseAvailable } from "../helpers/db.js";
import { signLikeQStash } from "../helpers/qstash-signature.js";

/**
 * The hourly safety net end to end: signed schedule delivery in, re-arms out,
 * plus the heartbeat the watchdog writes. Contract: DISPATCH_FLOW s7.
 *
 * Other test files run in parallel against the same database and leave their
 * own SENDING campaigns, so assertions look only at this file's campaigns.
 */

const available = await databaseAvailable();

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const STALE_MS = WATCHDOG_CONFIG.HEARTBEAT_STALE_SECONDS * 1000;

function sign(path: string, raw: string) {
  return signLikeQStash({ signingKey: env.QSTASH_CURRENT_SIGNING_KEY, url: `${env.APP_BASE_URL}${path}`, body: raw });
}

describe.skipIf(!available)("watchdog safety net against real Postgres", () => {
  const f = createControlPlaneFixtures("wd-sweep");

  beforeAll(() => f.setup());
  afterAll(() => f.teardown());

  function harness(opts: { heartbeat?: WatchdogHeartbeat; rearmFailsFor?: string } = {}) {
    const heartbeat = opts.heartbeat ?? memoryHeartbeat(() => NOW);
    const rearms: { campaignId: string; epoch: number; run: number }[] = [];
    const queue = {
      republishChunks: vi.fn(async () => []),
      rearm: vi.fn(async (campaignId: string, epoch: number, run: number) => {
        if (campaignId === opts.rearmFailsFor) throw new Error("qstash down");
        rearms.push({ campaignId, epoch, run });
        return `wd_${run}`;
      }),
    };
    const app = createApp({
      internal: {
        watchdog: { db, publisher: okPublisher().publisher, queue, heartbeat, now: () => NOW },
        watchdogSweep: { db, heartbeat, queue, now: () => NOW },
      },
    });
    const post = (path: string, body: unknown) => {
      const raw = JSON.stringify(body);
      return request(app).post(path).set("Content-Type", "application/json").set("Upstash-Signature", sign(path, raw)).send(raw);
    };
    return {
      heartbeat,
      rearms,
      sweep: () => post(ROUTES.INTERNAL_JOBS.WATCHDOG_SWEEP, {}),
      watchdog: (body: unknown) => post(ROUTES.INTERNAL_JOBS.WATCHDOG, body),
      rearmsFor: (id: string) => rearms.filter((r) => r.campaignId === id),
    };
  }

  async function sendingCampaign(epoch = 0) {
    const c = await f.createCampaign({ recipients: 1, status: "SENDING" });
    if (epoch !== 0) await f.sql`update campaigns set epoch = ${epoch} where id = ${c.id}`;
    // One open chunk, so a watchdog run keeps the campaign SENDING.
    await f.sql`
      insert into dispatch_chunks (id, campaign_id, chunk_index, recipient_ids, status, idempotency_key, recipient_count, epoch)
      select ${randomUUID()}, ${c.id}, 0, array_agg(id), 'QUEUED', ${`ecx/${c.id}/chunk-0`}, count(*), ${epoch}
      from campaign_recipients where campaign_id = ${c.id}
    `;
    return c;
  }

  it("a watchdog run records its heartbeat", async () => {
    const h = harness();
    const c = await sendingCampaign(1);

    await h.watchdog({ campaignId: c.id, epoch: 1, run: 6 });

    expect((await h.heartbeat.read([c.id])).get(c.id)).toEqual({ epoch: 1, run: 6, at: NOW });
  });

  it("a heartbeat failure does not stop the run", async () => {
    const broken: WatchdogHeartbeat = {
      kind: "memory",
      beat: vi.fn(async () => Promise.reject(new Error("redis down"))),
      read: vi.fn(async () => new Map()),
    };
    const h = harness({ heartbeat: broken });
    const c = await sendingCampaign();

    const res = await h.watchdog({ campaignId: c.id, epoch: 0, run: 0 });

    expect(res.status).toBe(200);
    expect(h.rearmsFor(c.id)).toEqual([{ campaignId: c.id, epoch: 0, run: 1 }]);
  });

  it("leaves live chains alone and revives stale, missing and older-epoch ones", async () => {
    const h = harness();
    const live = await sendingCampaign();
    const stale = await sendingCampaign(2);
    const missing = await sendingCampaign();
    const olderEpoch = await sendingCampaign(3);
    const paused = await f.createCampaign({ recipients: 1, status: "PAUSED" });

    await h.heartbeat.beat(live.id, { epoch: 0, run: 12, at: NOW - 90_000 });
    await h.heartbeat.beat(stale.id, { epoch: 2, run: 30, at: NOW - STALE_MS - 1 });
    await h.heartbeat.beat(olderEpoch.id, { epoch: 2, run: 50, at: NOW });

    const res = await h.sweep();

    expect(res.status).toBe(200);
    expect(res.body.result).toBe("committed");
    expect(h.rearmsFor(live.id)).toEqual([]);
    expect(h.rearmsFor(stale.id)).toEqual([{ campaignId: stale.id, epoch: 2, run: 31 }]);
    expect(h.rearmsFor(missing.id)).toEqual([{ campaignId: missing.id, epoch: 0, run: 0 }]);
    expect(h.rearmsFor(olderEpoch.id)).toEqual([{ campaignId: olderEpoch.id, epoch: 3, run: 0 }]);
    expect(h.rearmsFor(paused.id)).toEqual([]);
  });

  it("answers 503 when a re-arm fails, so QStash retries the sweep, and still revives the rest", async () => {
    const failing = await sendingCampaign();
    const other = await sendingCampaign();
    const h = harness({ rearmFailsFor: failing.id });

    const res = await h.sweep();

    expect(res.status).toBe(503);
    expect(h.rearmsFor(other.id)).toHaveLength(1);
  });

  it("treats every chain as lost when the heartbeat store cannot be read", async () => {
    const unreadable: WatchdogHeartbeat = {
      kind: "memory",
      beat: vi.fn(async () => {}),
      read: vi.fn(async () => Promise.reject(new Error("redis down"))),
    };
    const h = harness({ heartbeat: unreadable });
    const c = await sendingCampaign();

    const res = await h.sweep();

    expect(res.status).toBe(200);
    expect(h.rearmsFor(c.id)).toEqual([{ campaignId: c.id, epoch: 0, run: 0 }]);
  });

  it("rejects an unsigned sweep", async () => {
    const res = await request(createApp()).post(ROUTES.INTERNAL_JOBS.WATCHDOG_SWEEP).send("{}");
    expect(res.status).toBe(401);
  });
});
