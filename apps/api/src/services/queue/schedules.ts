import type { Client } from "@upstash/qstash";
import { QSTASH_CONFIG, ROUTES, WATCHDOG_CONFIG } from "../../config/constants.js";
import { env } from "../../config/env.js";
import { FLOW_CONTROL_KEY } from "../campaigns/adapters/qstash.js";

/**
 * Operator-side QStash setup: the hourly safety-net schedule and the global
 * kill switch (DISPATCH_FLOW s6.5, s7). Run from scripts/qstash-schedules.ts
 * and scripts/kill-switch.ts, never from a request.
 */

export const watchdogSweepUrl = () => `${env.APP_BASE_URL}${ROUTES.INTERNAL_JOBS.WATCHDOG_SWEEP}`;

/** Fields of the SDK's CreateScheduleRequest that this module sets. */
export interface SweepScheduleRequest {
  scheduleId: string;
  destination: string;
  cron: string;
  method: "POST";
  body: string;
  headers: Record<string, string>;
  retries: number;
  timeout: number;
}

/**
 * The schedule, with a fixed scheduleId: QStash updates the schedule with that
 * ID instead of creating another, so running the setup script twice leaves
 * exactly one. Cron is evaluated in UTC.
 */
export function sweepScheduleRequest(): SweepScheduleRequest {
  return {
    scheduleId: WATCHDOG_CONFIG.SWEEP_SCHEDULE_ID,
    destination: watchdogSweepUrl(),
    cron: WATCHDOG_CONFIG.SWEEP_CRON,
    method: "POST",
    body: "{}",
    headers: { "Content-Type": "application/json" },
    retries: QSTASH_CONFIG.RETRY_COUNT,
    timeout: QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS,
  };
}

/**
 * True when QStash would be asked to call a URL it cannot reach: the cloud
 * service calling localhost. The local dev server (QSTASH_URL on localhost)
 * can reach it fine.
 */
export function destinationUnreachable(destination: string, qstashUrl: string): boolean {
  const isLocal = (url: string) => {
    try {
      return ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(new URL(url).hostname);
    } catch {
      return false;
    }
  };
  return isLocal(destination) && !isLocal(qstashUrl);
}

/** The slices of the SDK used here; tests substitute fakes. */
export type ScheduleApi = Pick<Client["schedules"], "create" | "get">;
export type FlowControlApi = Pick<Client["flowControl"], "get" | "pause" | "resume">;

export async function ensureSweepSchedule(schedules: ScheduleApi): Promise<{ scheduleId: string; request: SweepScheduleRequest }> {
  const request = sweepScheduleRequest();
  const { scheduleId } = await schedules.create(request);
  return { scheduleId, request };
}

export type KillSwitchCommand = "pause" | "resume" | "status";

export interface KillSwitchState {
  key: string;
  paused: boolean;
  /** Messages waiting on the key, when QStash reports it. */
  waitlistSize: number | null;
}

/**
 * Pauses or resumes delivery on the one flow-control key every chunk message
 * uses, which stops or restarts every campaign at once without dropping a
 * message. Paused messages wait in QStash; send-chunk is simply not called.
 * Always reports the state after the command.
 */
export async function runKillSwitch(command: KillSwitchCommand, api: FlowControlApi): Promise<KillSwitchState> {
  if (command === "pause") await api.pause(FLOW_CONTROL_KEY);
  if (command === "resume") await api.resume(FLOW_CONTROL_KEY);
  const info = await api.get(FLOW_CONTROL_KEY);
  return {
    key: FLOW_CONTROL_KEY,
    paused: info.isPaused === true,
    waitlistSize: typeof info.waitListSize === "number" ? info.waitListSize : null,
  };
}
