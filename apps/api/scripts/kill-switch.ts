/**
 * Global emergency stop for email delivery (DISPATCH_FLOW s6.5).
 *
 *   npm --prefix apps/api run queue:kill-switch -- status
 *   npm --prefix apps/api run queue:kill-switch -- pause
 *   npm --prefix apps/api run queue:kill-switch -- resume
 *
 * Pauses the QStash flow-control key every chunk message shares, so no
 * campaign sends anything until it is resumed. Nothing is dropped: queued
 * chunk messages wait in QStash and continue on resume. Chunks already inside
 * send-chunk finish. Campaign statuses do not change; to stop one campaign
 * for good, use Pause or Cancel on it instead.
 */
import { Client } from "@upstash/qstash";
import { env } from "../src/config/env.js";
import { qstashSdkBaseUrl } from "../src/services/campaigns/adapters/qstash.js";
import { runKillSwitch, type KillSwitchCommand } from "../src/services/queue/schedules.js";

const COMMANDS: readonly KillSwitchCommand[] = ["pause", "resume", "status"];

async function main(): Promise<void> {
  const command = process.argv[2] as KillSwitchCommand | undefined;
  if (!command || !COMMANDS.includes(command)) {
    console.error(`Usage: queue:kill-switch -- <${COMMANDS.join("|")}>`);
    process.exit(2);
  }

  const client = new Client({ token: env.QSTASH_TOKEN, baseUrl: qstashSdkBaseUrl(env.QSTASH_URL) });
  const state = await runKillSwitch(command, client.flowControl);

  console.log(`QStash ${env.QSTASH_URL}, flow-control key "${state.key}":`);
  console.log(`  delivery     ${state.paused ? "PAUSED (no campaign is sending)" : "running"}`);
  if (state.waitlistSize !== null) console.log(`  waiting      ${state.waitlistSize} message(s)`);
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
