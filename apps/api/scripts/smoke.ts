/**
 * Local smoke check against a RUNNING server.
 *
 * The test suite mounts the app in-process with Supertest. This drives it over
 * a real socket instead, which is where raw-body handling, header casing and
 * middleware ordering can behave differently.
 *
 *   npm --prefix apps/api run dev        # in one terminal
 *   npm --prefix apps/api run smoke      # in another
 *
 * It is also the harness for the ngrok check: point APP_BASE_URL at the tunnel,
 * run the server behind it, and publish a real QStash message.
 */
import { Webhook } from "svix";
import { env } from "../src/config/env.js";
import { INTERNAL_JOBS_PREFIX, API_V1_PREFIX } from "../src/config/constants.js";
import { signLikeQStash } from "../tests/helpers/qstash-signature.js";

const BASE = env.APP_BASE_URL;
const SEND_CHUNK = `${INTERNAL_JOBS_PREFIX}/send-chunk`;
const RESEND_HOOK = `${API_V1_PREFIX}/webhooks/resend`;

let failures = 0;

async function check(name: string, expected: number, path: string, init: RequestInit = {}) {
  let status: number | string;
  try {
    const res = await fetch(`${BASE}${path}`, init);
    status = res.status;
  } catch (err) {
    status = err instanceof Error ? err.message : String(err);
  }

  const ok = status === expected;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${String(status).padEnd(6)} (expected ${expected})  ${name}`);
}

const json = { "Content-Type": "application/json" };
const body = JSON.stringify({ campaignId: "c-1", chunkId: "k-1" });

console.log(`\nSmoke check against ${BASE}\n`);

await check("health is public", 200, "/health");
await check("unknown route returns the shared 404 envelope", 404, "/nope");

// --- internal job routes: QStash signature is the only access control -------
await check("internal job route rejects an unsigned caller", 401, SEND_CHUNK, {
  method: "POST",
  headers: json,
  body,
});

await check("internal job route rejects a signature for another URL", 401, SEND_CHUNK, {
  method: "POST",
  headers: {
    ...json,
    "Upstash-Signature": signLikeQStash({
      signingKey: env.QSTASH_CURRENT_SIGNING_KEY,
      url: `${BASE}/internal/jobs/somewhere-else`,
      body,
    }),
  },
  body,
});

// 404 here is SUCCESS: the signature verified, then no route matched because
// send-chunk is not implemented yet. A 401 would mean verification failed.
await check("VALID signature passes the guard (404 = verified, no route yet)", 404, SEND_CHUNK, {
  method: "POST",
  headers: {
    ...json,
    "Upstash-Signature": signLikeQStash({
      signingKey: env.QSTASH_CURRENT_SIGNING_KEY,
      url: `${BASE}${SEND_CHUNK}`,
      body,
    }),
  },
  body,
});

await check("rotation: a NEXT-key signature also passes", 404, SEND_CHUNK, {
  method: "POST",
  headers: {
    ...json,
    "Upstash-Signature": signLikeQStash({
      signingKey: env.QSTASH_NEXT_SIGNING_KEY,
      url: `${BASE}${SEND_CHUNK}`,
      body,
    }),
  },
  body,
});

// --- webhook route: Svix signature, no bearer -------------------------------
const event = JSON.stringify({ type: "email.delivered", data: { email_id: "re_1" } });
const svixId = "msg_smoke";
const at = new Date();

await check("webhook route rejects an unsigned caller", 400, RESEND_HOOK, {
  method: "POST",
  headers: json,
  body: event,
});

await check("VALID Svix signature passes the guard (404 = verified, no route yet)", 404, RESEND_HOOK, {
  method: "POST",
  headers: {
    ...json,
    "svix-id": svixId,
    "svix-timestamp": Math.floor(at.getTime() / 1000).toString(),
    "svix-signature": new Webhook(env.RESEND_WEBHOOK_SECRET).sign(svixId, at, event),
  },
  body: event,
});

console.log(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} check(s) FAILED.\n`);
process.exit(failures === 0 ? 0 : 1);
