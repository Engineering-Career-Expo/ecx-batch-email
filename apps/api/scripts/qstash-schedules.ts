/**
 * Creates or updates the hourly watchdog safety-net schedule in QStash
 * (DISPATCH_FLOW s7).
 *
 *   npm --prefix apps/api run queue:schedules
 *
 * Safe to run again: the schedule has a fixed ID, so QStash updates it rather
 * than adding a second. Uses QSTASH_URL / QSTASH_TOKEN / APP_BASE_URL from
 * apps/api/.env. APP_BASE_URL must be the public URL QStash can reach.
 */
import { Client } from "@upstash/qstash";
import { env } from "../src/config/env.js";
import { qstashSdkBaseUrl } from "../src/services/campaigns/adapters/qstash.js";
import { destinationUnreachable, ensureSweepSchedule, sweepScheduleRequest } from "../src/services/queue/schedules.js";

async function main(): Promise<void> {
  const planned = sweepScheduleRequest();
  if (destinationUnreachable(planned.destination, env.QSTASH_URL)) {
    console.error(
      `Refusing: QStash at ${env.QSTASH_URL} cannot reach ${planned.destination}.\n` +
        "Set APP_BASE_URL to the public URL (or a tunnel), or point QSTASH_URL at the local dev server."
    );
    process.exit(1);
  }

  const client = new Client({ token: env.QSTASH_TOKEN, baseUrl: qstashSdkBaseUrl(env.QSTASH_URL) });
  const { scheduleId, request } = await ensureSweepSchedule(client.schedules);
  const stored = await client.schedules.get(scheduleId);

  console.log(`Schedule ${scheduleId} is set on ${env.QSTASH_URL}`);
  console.log(`  cron         ${stored.cron} (UTC)`);
  console.log(`  destination  ${stored.destination}`);
  console.log(`  retries      ${request.retries}`);
  console.log(`  paused       ${stored.isPaused ? "yes" : "no"}`);
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
