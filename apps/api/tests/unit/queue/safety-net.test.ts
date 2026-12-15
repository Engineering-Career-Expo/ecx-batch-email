import { describe, expect, it, vi } from "vitest";
import { QSTASH_CONFIG, WATCHDOG_CONFIG } from "../../../src/config/constants.js";
import { env } from "../../../src/config/env.js";
import { heartbeatKey, memoryHeartbeat, upstashHeartbeat, type HeartbeatRedis } from "../../../src/services/queue/heartbeat.js";
import {
  destinationUnreachable,
  ensureSweepSchedule,
  runKillSwitch,
  sweepScheduleRequest,
  type FlowControlApi,
  type ScheduleApi,
} from "../../../src/services/queue/schedules.js";
import { sweepDecision } from "../../../src/services/queue/watchdog-sweep.js";

const STALE_MS = WATCHDOG_CONFIG.HEARTBEAT_STALE_SECONDS * 1000;

describe("sweepDecision", () => {
  const now = 10_000_000;

  it("leaves a chain that beat recently at the current epoch alone", () => {
    expect(sweepDecision(2, { epoch: 2, run: 9, at: now - 60_000 }, now)).toEqual({ revive: false });
    expect(sweepDecision(2, { epoch: 2, run: 9, at: now - STALE_MS }, now)).toEqual({ revive: false });
  });

  it("re-arms the run a stale chain would have armed next, so a slow chain dedups with it", () => {
    expect(sweepDecision(2, { epoch: 2, run: 9, at: now - STALE_MS - 1 }, now)).toEqual({
      revive: true,
      run: 10,
      reason: "STALE",
    });
  });

  it("arms run 0 when there is no beat, sharing dispatch's dedup ID", () => {
    expect(sweepDecision(0, undefined, now)).toEqual({ revive: true, run: 0, reason: "NO_HEARTBEAT" });
  });

  it("arms run 0 of the new epoch when the last beat is from an older one", () => {
    expect(sweepDecision(3, { epoch: 2, run: 40, at: now }, now)).toEqual({ revive: true, run: 0, reason: "OLDER_EPOCH" });
  });
});

describe("heartbeat stores", () => {
  it("upstash: writes JSON with the TTL and reads back only well-formed beats, in batches", async () => {
    const store = new Map<string, unknown>();
    const redis: HeartbeatRedis = {
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, JSON.parse(value)); // @upstash/redis hands stored JSON back parsed
        return "OK";
      }),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
    };
    const hb = upstashHeartbeat(redis);

    await hb.beat("a", { epoch: 1, run: 4, at: 123 });
    store.set(heartbeatKey("junk"), { epoch: "x" });
    store.set(heartbeatKey("raw"), JSON.stringify({ epoch: 0, run: 1, at: 5 }));

    expect(redis.set).toHaveBeenCalledWith("ecx:wd:a", JSON.stringify({ epoch: 1, run: 4, at: 123 }), {
      ex: WATCHDOG_CONFIG.HEARTBEAT_TTL_SECONDS,
    });

    const ids = ["a", "junk", "raw", ...Array.from({ length: 150 }, (_, i) => `none${i}`)];
    const beats = await hb.read(ids);

    expect(redis.mget).toHaveBeenCalledTimes(2);
    expect([...beats.entries()]).toEqual([
      ["a", { epoch: 1, run: 4, at: 123 }],
      ["raw", { epoch: 0, run: 1, at: 5 }],
    ]);
  });

  it("memory: keeps the last beat until the TTL passes", async () => {
    let now = 0;
    const hb = memoryHeartbeat(() => now);
    await hb.beat("a", { epoch: 0, run: 1, at: 0 });
    await hb.beat("a", { epoch: 0, run: 2, at: 60_000 });

    expect((await hb.read(["a", "b"])).get("a")).toEqual({ epoch: 0, run: 2, at: 60_000 });
    now = WATCHDOG_CONFIG.HEARTBEAT_TTL_SECONDS * 1000 + 1;
    expect((await hb.read(["a"])).size).toBe(0);
  });
});

describe("safety-net schedule", () => {
  it("targets the sweep route hourly under a fixed schedule ID", () => {
    expect(sweepScheduleRequest()).toEqual({
      scheduleId: "ecx-watchdog-sweep",
      destination: `${env.APP_BASE_URL}/internal/jobs/watchdog-sweep`,
      cron: "0 * * * *",
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
      retries: QSTASH_CONFIG.RETRY_COUNT,
      timeout: QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS,
    });
  });

  it("creates it through the SDK with that request", async () => {
    const schedules = { create: vi.fn(async () => ({ scheduleId: "ecx-watchdog-sweep" })), get: vi.fn() };
    const result = await ensureSweepSchedule(schedules as unknown as ScheduleApi);
    expect(schedules.create).toHaveBeenCalledWith(sweepScheduleRequest());
    expect(result.scheduleId).toBe("ecx-watchdog-sweep");
  });

  it.each([
    ["http://localhost:4000/x", "https://qstash.upstash.io/v2", true],
    ["http://127.0.0.1:4000/x", "https://qstash.upstash.io", true],
    ["http://localhost:4000/x", "http://127.0.0.1:8080/v2", false],
    ["https://api.ecx.com.ng/x", "https://qstash.upstash.io/v2", false],
  ])("destinationUnreachable(%s via %s) = %s", (destination, qstash, expected) => {
    expect(destinationUnreachable(destination, qstash)).toBe(expected);
  });
});

describe("kill switch", () => {
  function fakeFlowControl(paused: boolean) {
    let state = paused;
    const api = {
      pause: vi.fn(async () => {
        state = true;
      }),
      resume: vi.fn(async () => {
        state = false;
      }),
      get: vi.fn(async (key: string) => ({ flowControlKey: key, isPaused: state, waitListSize: 7 })),
    };
    return api;
  }

  it("pauses the shared resend-global key and reports the result", async () => {
    const api = fakeFlowControl(false);
    const state = await runKillSwitch("pause", api as unknown as FlowControlApi);
    expect(api.pause).toHaveBeenCalledWith("resend-global");
    expect(state).toEqual({ key: "resend-global", paused: true, waitlistSize: 7 });
  });

  it("resumes it", async () => {
    const api = fakeFlowControl(true);
    expect((await runKillSwitch("resume", api as unknown as FlowControlApi)).paused).toBe(false);
    expect(api.resume).toHaveBeenCalledWith("resend-global");
  });

  it("status changes nothing", async () => {
    const api = fakeFlowControl(true);
    expect((await runKillSwitch("status", api as unknown as FlowControlApi)).paused).toBe(true);
    expect(api.pause).not.toHaveBeenCalled();
    expect(api.resume).not.toHaveBeenCalled();
  });
});
