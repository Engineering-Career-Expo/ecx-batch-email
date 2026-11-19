/**
 * ECX 7.0 Batch Email Service — Phase 1 Spike
 *
 * Purpose: de-risk external API behaviour BEFORE writing production routes.
 *
 * Default run (`npm run test:spike`) is OFFLINE and free: no network, no quota.
 * Live run   (`npm run test:spike:live`, i.e. `--live`) calls the real QStash and Resend
 * APIs, prints how many emails it will send, and asks for confirmation (`--yes` skips it).
 *
 * OFFLINE
 *   1. QStash signature rules, using the real SDK Receiver (hand-signed tokens)
 *   2. Bisection logic (simulator): bad recipient, non-recipient errors, 429 handling
 * LIVE (--live)
 *   3. QStash publish + read-back of stored flow control / retry / callback settings
 *   4. Resend batch + idempotency replay returns the same email ids
 *   5. Resend rejects a batch with an invalid `from` WITHOUT bisecting (sends nothing)
 *   6. Resend atomic 422 on a bad recipient, real bisection, 422 replay behaviour
 *   7. Resend latency (max of a few real batches, limit 15s)
 * TUNNEL (--live + SPIKE_TUNNEL_URL pointing at SPIKE_TUNNEL_PORT on this machine)
 *   8. A REAL QStash delivery is signature-verified by our Receiver
 *   9. Real retry count, failure callback, and 489 + non-retryable header behaviour
 *
 * Skipped tests make the run INCOMPLETE (exit 2), never GO. Known gaps are always listed.
 *
 * Quota note: Resend's free plan is 100 emails/day. A full live run sends roughly
 * 4N + 8 emails (N = SPIKE_RESEND_BATCH_SIZE, default 10) to @resend.dev test inboxes.
 */

import "dotenv/config";
import { config as loadEnv } from "dotenv";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Client, Receiver } from "@upstash/qstash";
import { Resend } from "resend";
import { z } from "zod";
import { RESEND_LIMITS, QSTASH_CONFIG, RETRY_POLICY, ROUTES } from "../../src/config/constants.js";

// The spike may be run from apps/api or the repo root; load a root .env too.
loadEnv({ path: resolve(process.cwd(), "../../.env") });

// ---------------------------------------------------------------------------
// Config. (A subset of env.ts's schema, with the live keys optional. env.ts is not
// imported because it throws at import time when ANY production variable is missing.)
// ---------------------------------------------------------------------------
const spikeEnv = z
  .object({
    QSTASH_URL: z.string().url().default(QSTASH_CONFIG.DEFAULT_URL),
    QSTASH_TOKEN: z.string().min(1).optional(),
    QSTASH_CURRENT_SIGNING_KEY: z.string().min(1).optional(),
    QSTASH_NEXT_SIGNING_KEY: z.string().min(1).optional(),
    RESEND_API_KEY: z.string().min(1).optional(),
    SPIKE_RESEND_BATCH_SIZE: z.coerce.number().int().min(4).max(RESEND_LIMITS.MAX_BATCH_SIZE).default(10),
    SPIKE_RESEND_FROM: z.string().default("ECX Spike <onboarding@resend.dev>"),
    SPIKE_QSTASH_DEST_URL: z.string().url().default("https://httpbin.org/post"),
    SPIKE_TUNNEL_URL: z.string().url().optional(),
    SPIKE_TUNNEL_PORT: z.coerce.number().int().default(4100),
  })
  .parse(process.env);

const LIVE = process.argv.includes("--live");
const ASSUME_YES = process.argv.includes("--yes");
// --only=tunnel: run just the QStash tunnel tests (8-9); no Resend calls, no email quota used
const ONLY_TUNNEL = process.argv.includes("--only=tunnel");
const LATENCY_SAMPLES = 3;

// ---------------------------------------------------------------------------
// Types & helpers
// ---------------------------------------------------------------------------
type Status = "PASS" | "FAIL" | "SKIP";

interface Recipient {
  id: string;
  email: string;
  name: string;
}

interface SendResponse {
  ok: boolean;
  /** The provider rejected the batch because of a RECIPIENT address (splitting can help) */
  recipientError: boolean;
  rateLimited: boolean;
  error?: string;
  /** email ids returned by the provider on success */
  ids?: string[];
}

type SendFn = (idempotencyKey: string, recipients: Recipient[]) => Promise<SendResponse>;

interface BatchSendResult {
  successfulRecipients: string[];
  failedRecipients: Array<{ id: string; email: string; reason: string }>;
  apiCallsMade: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const testInbox = (label: string) => `delivered+${label}@resend.dev`;

async function waitFor(cond: () => boolean, timeoutMs: number, stepMs = 250): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(stepMs);
  }
  return cond();
}

function makeRecipients(prefix: string, count: number, badIndex?: number): Recipient[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_${i + 1}`,
    email: i === badIndex ? "not-a-valid-address" : testInbox(`${prefix}-${i + 1}`),
    name: `Spike ${i + 1}`,
  }));
}

// ---------------------------------------------------------------------------
// Resend error classification
// Splitting a batch only helps when the problem is a RECIPIENT. A bad `from`, subject, etc.
// affects every email, so bisecting would waste ~2N calls and fail everyone.
// ---------------------------------------------------------------------------
export function classifyResendError(e: { name?: string; message?: string; statusCode?: number }) {
  const message = e.message ?? "";
  const isValidation = e.statusCode === 422 || e.name === "validation_error";
  const mentionsRecipient = /`to`|\bto\b[^.]{0,20}\bfield\b|\brecipient/i.test(message);
  return {
    recipientError: isValidation && mentionsRecipient,
    rateLimited: e.statusCode === 429 || e.name === "rate_limit_exceeded",
    text: `${e.name ?? "error"}: ${message}`,
  };
}

// ---------------------------------------------------------------------------
// Bisection (pure; transport injected so it runs against a simulator OR real Resend).
// Sequential on purpose: Resend's default limit is 2 req/s, parallel splits would 429.
// ---------------------------------------------------------------------------
export async function bisectAndSendBatch(
  send: SendFn,
  campaignId: string,
  chunkId: string,
  recipients: Recipient[],
  opts: { backoffMs?: readonly number[] } = {}
): Promise<BatchSendResult> {
  const backoff = opts.backoffMs ?? RETRY_POLICY.RESEND_BACKOFF_MS;

  async function run(list: Recipient[], depth: number, path: string): Promise<BatchSendResult> {
    const idempotencyKey =
      path === "" ? `ecx/${campaignId}/chunk-${chunkId}` : `ecx/${campaignId}/chunk-${chunkId}-b${depth}-${path}`;

    let response = await send(idempotencyKey, list);
    let calls = 1;

    // Transient 429: back off and retry the SAME payload with the SAME key
    for (let attempt = 0; response.rateLimited && attempt < RETRY_POLICY.RESEND_MAX_ATTEMPTS; attempt++) {
      await sleep(backoff[Math.min(attempt, backoff.length - 1)] ?? 0);
      response = await send(idempotencyKey, list);
      calls++;
    }

    if (response.ok) {
      return { successfulRecipients: list.map((r) => r.id), failedRecipients: [], apiCallsMade: calls };
    }

    const failAll = (reason: string): BatchSendResult => ({
      successfulRecipients: [],
      failedRecipients: list.map((r) => ({ id: r.id, email: r.email, reason })),
      apiCallsMade: calls,
    });

    // Only a recipient-specific rejection can be fixed by splitting.
    if (!response.recipientError) return failAll(response.error ?? "Non-recipient provider error");
    if (list.length === 1) return failAll(response.error ?? "Recipient rejected by provider");
    if (depth >= RETRY_POLICY.MAX_BISECT_DEPTH) return failAll("Max bisection depth reached");

    const mid = Math.floor(list.length / 2);
    const left = await run(list.slice(0, mid), depth + 1, path + "L");
    const right = await run(list.slice(mid), depth + 1, path + "R");

    return {
      successfulRecipients: [...left.successfulRecipients, ...right.successfulRecipients],
      failedRecipients: [...left.failedRecipients, ...right.failedRecipients],
      apiCallsMade: calls + left.apiCallsMade + right.apiCallsMade,
    };
  }

  return run(recipients, 1, "");
}

// In-memory stand-in used ONLY by the offline tests
function makeSimulator(): SendFn {
  const seen = new Set<string>();
  return async (key, recipients) => {
    if (seen.has(key)) return { ok: true, recipientError: false, rateLimited: false };
    const bad = recipients.find((r) => !r.email.includes("@") || r.email.endsWith(".invalid"));
    if (bad) return { ok: false, recipientError: true, rateLimited: false, error: `invalid \`to\`: ${bad.email}` };
    seen.add(key);
    return { ok: true, recipientError: false, rateLimited: false };
  };
}

// Real Resend transport
function makeResendSender(resend: Resend, from: string = spikeEnv.SPIKE_RESEND_FROM): SendFn {
  return async (idempotencyKey, recipients) => {
    const { data, error } = await resend.batch.send(
      recipients.map((r) => ({
        from,
        to: [r.email],
        subject: "ECX spike test",
        html: `<p>Hello ${r.name}, this is a Phase 1 spike test.</p>`,
      })),
      { idempotencyKey }
    );
    if (error) {
      const c = classifyResendError(error as { name?: string; message?: string; statusCode?: number });
      return { ok: false, recipientError: c.recipientError, rateLimited: c.rateLimited, error: c.text };
    }
    const ids = data?.data?.map((d) => d.id) ?? [];
    if (ids.length !== recipients.length) {
      return {
        ok: false,
        recipientError: false,
        rateLimited: false,
        error: `Expected ${recipients.length} ids back, got ${ids.length}`,
      };
    }
    return { ok: true, recipientError: false, rateLimited: false, ids };
  };
}

// ---------------------------------------------------------------------------
// QStash signature helpers
// ---------------------------------------------------------------------------
// Hand-built QStash-style JWT. This proves the SDK's RULES (what it accepts/rejects) —
// NOT that real QStash signs the same way. Test 8 covers real signatures.
function signLikeQStash(signingKey: string, url: string, body: string, expiresInSec = 300): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: "Upstash",
      sub: url,
      exp: now + expiresInSec,
      nbf: now - 5,
      iat: now,
      jti: randomUUID(),
      body: createHash("sha256").update(body).digest("base64url"),
    })
  ).toString("base64url");
  const sig = createHmac("sha256", signingKey).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

async function rejects(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Local receiver for the tunnel tests (real QStash -> tunnel -> this server)
// ---------------------------------------------------------------------------
interface TunnelState {
  verifyResults: boolean[];
  failHits: number;
  nonRetryHits: number;
  failureCallbacks: string[];
}

function startTunnelServer(receiver: Receiver, publicBase: string, port: number) {
  const state: TunnelState = { verifyResults: [], failHits: 0, nonRetryHits: 0, failureCallbacks: [] };

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const path = (req.url ?? "").split("?")[0];
    const signature = String(req.headers["upstash-signature"] ?? "");

    if (path === "/spike/verify") {
      let valid = false;
      try {
        valid = await receiver.verify({ signature, body, url: `${publicBase}${path}` });
      } catch {
        valid = false;
      }
      state.verifyResults.push(valid);
      res.writeHead(valid ? 200 : 401).end();
    } else if (path === "/spike/ping") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("pong");
    } else if (path === "/spike/fail") {
      state.failHits++;
      res.writeHead(500).end("spike forced failure");
    } else if (path === "/spike/nonretry") {
      state.nonRetryHits++;
      res.writeHead(489, { "Upstash-NonRetryable-Error": "true" }).end("spike non-retryable");
    } else if (path === "/spike/failure-callback") {
      state.failureCallbacks.push(body.slice(0, 200));
      res.writeHead(200).end();
    } else {
      res.writeHead(404).end();
    }
  });

  return new Promise<{ state: TunnelState; close: () => Promise<void> }>((resolveStart, reject) => {
    server.once("error", reject);
    server.listen(port, () =>
      resolveStart({ state, close: () => new Promise<void>((r) => server.close(() => r())) })
    );
  });
}

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------
const results: Array<{ name: string; status: Status; note?: string }> = [];

async function runTest(name: string, fn: () => Promise<{ skip?: string } | void>) {
  console.log(`\n▶ ${name}`);
  try {
    const out = await fn();
    if (out && out.skip) {
      console.log(`  ○ SKIPPED: ${out.skip}`);
      results.push({ name, status: "SKIP", note: out.skip });
    } else {
      results.push({ name, status: "PASS" });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ✖ FAILED: ${message}`);
    results.push({ name, status: "FAIL", note: message });
  }
}

const ok = (msg: string) => console.log(`  ✔ ${msg}`);
const info = (msg: string) => console.log(`  ℹ ${msg}`);
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const needsLive = (what: string, have: unknown, tunnelTest = false) =>
  !LIVE
    ? { skip: "live tests not enabled (run with --live)" }
    : ONLY_TUNNEL && !tunnelTest
      ? { skip: "deselected (--only=tunnel)" }
      : !have
        ? { skip: `${what} not set` }
        : undefined;

async function confirmLiveRun(plan: string[]): Promise<boolean> {
  console.log("\nLive run will call real services:");
  plan.forEach((p) => console.log(`  - ${p}`));
  if (ASSUME_YES) return true;
  if (!process.stdin.isTTY) {
    console.error("Not an interactive terminal: pass --yes to confirm a live run.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Continue? [y/N] ")).trim().toLowerCase();
  rl.close();
  return answer === "y" || answer === "yes";
}

export async function runPhase1Spike() {
  console.log("===============================================================");
  console.log("   ECX 7.0 BATCH EMAIL SERVICE — PHASE 1 SPIKE");
  console.log("===============================================================");

  const N = spikeEnv.SPIKE_RESEND_BATCH_SIZE;
  const { QSTASH_TOKEN, RESEND_API_KEY, SPIKE_TUNNEL_URL } = spikeEnv;
  const resend = LIVE && !ONLY_TUNNEL && RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
  const qstash = LIVE && QSTASH_TOKEN ? new Client({ token: QSTASH_TOKEN, baseUrl: spikeEnv.QSTASH_URL }) : null;

  console.log(`Mode: ${LIVE ? "LIVE (--live)" : "OFFLINE (no network, no quota)"}`);

  if (LIVE) {
    const plan = [
      qstash ? "QStash: publish test messages (cancelled / sent to a public echo URL)" : "QStash: skipped (no QSTASH_TOKEN)",
      ONLY_TUNNEL
        ? "Resend: not used (--only=tunnel)"
        : resend
        ? `Resend: about ${N + (N - 1) + LATENCY_SAMPLES * N} real emails to @resend.dev test inboxes (free plan: 100/day)`
        : "Resend: skipped (no RESEND_API_KEY)",
      SPIKE_TUNNEL_URL ? `Tunnel: local server on :${spikeEnv.SPIKE_TUNNEL_PORT}, reached via ${SPIKE_TUNNEL_URL}` : "Tunnel tests: skipped (no SPIKE_TUNNEL_URL)",
    ];
    if (!(await confirmLiveRun(plan))) {
      console.error("Live run cancelled. Nothing was sent.");
      process.exit(3);
    }
  }

  // ---- 1. Signature rules (offline) ----------------------------------------
  await runTest("[1/9] QStash signature rules (offline, real SDK Receiver, hand-signed tokens)", async () => {
    const currentKey = "spike_current_signing_key_0123456789";
    const nextKey = "spike_next_signing_key_9876543210";
    const url = `https://example.com${ROUTES.INTERNAL_JOBS.SEND_CHUNK}`;
    const body = JSON.stringify({ chunkId: "chunk_001", epoch: 1 });
    const receiver = new Receiver({ currentSigningKey: currentKey, nextSigningKey: nextKey });

    assert(
      (await receiver.verify({ signature: signLikeQStash(currentKey, url, body), body, url })) === true,
      "Valid signature (current key) was not accepted"
    );
    ok("Valid signature signed with the CURRENT key is accepted");

    assert(
      (await receiver.verify({ signature: signLikeQStash(nextKey, url, body), body, url })) === true,
      "Valid signature (next key) was not accepted"
    );
    ok("Valid signature signed with the NEXT key is accepted (rotation)");

    assert(
      await rejects(() => receiver.verify({ signature: signLikeQStash(currentKey, url, body), body: body + " ", url })),
      "Tampered body was accepted"
    );
    ok("Tampered body is rejected");

    assert(
      await rejects(() => receiver.verify({ signature: signLikeQStash("some_other_key_entirely", url, body), body, url })),
      "Signature from wrong key was accepted"
    );
    ok("Signature from an unknown key is rejected");

    assert(
      await rejects(() => receiver.verify({ signature: signLikeQStash(currentKey, url, body), body, url: "https://evil.com/x" })),
      "Signature for a different URL was accepted"
    );
    ok("Signature meant for a different URL is rejected");

    assert(await rejects(() => receiver.verify({ signature: "garbage", body, url })), "Garbage signature accepted");
    ok("Garbage signature is rejected");
    info("These hand-made tokens test the SDK's rules only. Test 8 checks a real QStash signature.");
  });

  // ---- 2. Bisection logic (offline) ----------------------------------------
  await runTest("[2/9] Bisection logic (offline simulator)", async () => {
    const one = await bisectAndSendBatch(makeSimulator(), "camp_sim", "chk_sim", makeRecipients("sim", 100, 42));
    assert(one.successfulRecipients.length === 99, `Expected 99 successes, got ${one.successfulRecipients.length}`);
    assert(one.failedRecipients.length === 1 && one.failedRecipients[0].id === "sim_43", "Wrong recipient isolated");
    ok(`100 recipients, 1 bad: isolated it and delivered 99 in ${one.apiCallsMade} calls`);

    const two = makeRecipients("sim2", 100, 3);
    two[90].email = "also-bad";
    const r2 = await bisectAndSendBatch(makeSimulator(), "camp_sim2", "chk_sim2", two);
    assert(r2.failedRecipients.length === 2 && r2.successfulRecipients.length === 98, "Two-bad-recipient case failed");
    ok("Two bad recipients in different halves are both isolated");

    // Non-recipient validation error (e.g. bad `from`): must fail fast, NOT bisect
    let calls = 0;
    const r3 = await bisectAndSendBatch(
      async () => {
        calls++;
        return { ok: false, recipientError: false, rateLimited: false, error: "validation_error: Invalid `from` field" };
      },
      "camp_from",
      "chk_from",
      makeRecipients("from", 100)
    );
    assert(calls === 1 && r3.failedRecipients.length === 100, `Expected 1 call, made ${calls}`);
    ok("Systemic (non-recipient) validation error fails the chunk in 1 call, no bisection");

    // 429 then success: same payload retried, nobody marked failed
    let n429 = 0;
    const r4 = await bisectAndSendBatch(
      async () =>
        n429++ < 2
          ? { ok: false, recipientError: false, rateLimited: true, error: "rate_limit_exceeded" }
          : { ok: true, recipientError: false, rateLimited: false },
      "camp_429",
      "chk_429",
      makeRecipients("r429", 10),
      { backoffMs: [0, 0, 0] }
    );
    assert(r4.failedRecipients.length === 0 && r4.apiCallsMade === 3, `429 recovery failed (calls=${r4.apiCallsMade})`);
    ok("429 twice then success: retried with backoff, all recipients sent, 3 calls");

    // Persistent 429: give up without bisecting
    let always = 0;
    const r5 = await bisectAndSendBatch(
      async () => {
        always++;
        return { ok: false, recipientError: false, rateLimited: true, error: "rate_limit_exceeded" };
      },
      "camp_429b",
      "chk_429b",
      makeRecipients("r429b", 10),
      { backoffMs: [0] }
    );
    assert(r5.failedRecipients.length === 10 && always === 1 + RETRY_POLICY.RESEND_MAX_ATTEMPTS, `Unexpected calls ${always}`);
    ok(`Persistent 429: stops after ${always} calls and fails the chunk (no bisection)`);

    // Classifier
    assert(classifyResendError({ name: "validation_error", message: "Invalid `to` field." }).recipientError, "`to` error not recipient");
    assert(!classifyResendError({ name: "validation_error", message: "Invalid `from` field." }).recipientError, "`from` error treated as recipient");
    assert(classifyResendError({ statusCode: 429, message: "slow down" }).rateLimited, "429 not detected");
    ok("Error classifier: `to` => recipient, `from` => systemic, 429 => rate limited");
  });

  // ---- 3. QStash publish + read-back (live) --------------------------------
  await runTest("[3/9] QStash publish + read-back of stored settings (live)", async () => {
    const skip = needsLive("QSTASH_TOKEN", qstash);
    if (skip || !qstash) return skip;

    const dedupId = `spike_${randomUUID()}`;
    const fc = QSTASH_CONFIG.FLOW_CONTROL;
    const publish = () =>
      qstash.publishJSON({
        url: spikeEnv.SPIKE_QSTASH_DEST_URL,
        body: { chunkId: "spike", epoch: 1 },
        deduplicationId: dedupId,
        retries: QSTASH_CONFIG.RETRY_COUNT,
        retryDelay: QSTASH_CONFIG.RETRY_DELAY_EXPRESSION,
        timeout: QSTASH_CONFIG.HTTP_TIMEOUT_SECONDS,
        failureCallback: spikeEnv.SPIKE_QSTASH_DEST_URL,
        flowControl: { key: "ecx-spike-resend", rate: fc.RATE, period: fc.PERIOD, parallelism: fc.PARALLELISM },
      });

    const first = await publish();
    assert("messageId" in first && first.messageId, "QStash did not return a messageId");
    ok(`Published; messageId=${first.messageId}`);

    try {
      const m = await qstash.messages.get(first.messageId);
      assert(m.flowControlKey === "ecx-spike-resend", `flowControlKey: ${m.flowControlKey}`);
      assert(m.rate === fc.RATE, `rate: expected ${fc.RATE}, got ${m.rate}`);
      assert(m.period === 1, `period: expected 1s, got ${m.period}`);
      assert(m.parallelism === fc.PARALLELISM, `parallelism: expected ${fc.PARALLELISM}, got ${m.parallelism}`);
      assert(m.maxRetries === QSTASH_CONFIG.RETRY_COUNT, `maxRetries: ${m.maxRetries}`);
      assert(m.failureCallback === spikeEnv.SPIKE_QSTASH_DEST_URL, `failureCallback: ${m.failureCallback}`);
      assert(m.retryDelayExpression === QSTASH_CONFIG.RETRY_DELAY_EXPRESSION, `retryDelayExpression: ${m.retryDelayExpression}`);
      ok(`Stored: key=${m.flowControlKey}, rate=${m.rate}/${m.period}s, parallelism=${m.parallelism}, retries=${m.maxRetries}`);
      ok("Stored failure callback and retry delay expression match what we sent");
      info("Not verifiable via read-back: the Upstash-Timeout value (not exposed on the message).");
    } finally {
      await qstash.messages.cancel(first.messageId).catch(() => undefined);
    }

    const second = await publish();
    assert((second as { deduplicated?: boolean }).deduplicated === true, "Same dedup id was not deduplicated");
    ok("Re-publishing the same deduplicationId is deduplicated");
  });

  // ---- 4. Resend batch + idempotency ids (live) ----------------------------
  await runTest(`[4/9] Resend batch of ${N} + idempotency replay returns same ids (live)`, async () => {
    const skip = needsLive("RESEND_API_KEY", resend);
    if (skip || !resend) return skip;

    const send = makeResendSender(resend);
    const recipients = makeRecipients("batch", N);
    const key = `ecx/spike-${randomUUID()}/chunk-1`;

    const first = await send(key, recipients);
    assert(first.ok && first.ids, `Batch send failed: ${first.error}`);
    ok(`Real batch of ${N} accepted; ${first.ids.length} email ids returned`);

    const replay = await send(key, recipients);
    assert(replay.ok && replay.ids, `Replay failed: ${replay.error}`);
    assert(
      JSON.stringify(replay.ids) === JSON.stringify(first.ids),
      "Replay returned DIFFERENT email ids: idempotency did not prevent a second send"
    );
    ok("Replay with the same idempotency key returned identical email ids (no second send)");
  });

  // ---- 5. Invalid `from` must not bisect (live, sends nothing) -------------
  await runTest("[5/9] Resend invalid `from` fails the whole chunk without bisecting (live)", async () => {
    const skip = needsLive("RESEND_API_KEY", resend);
    if (skip || !resend) return skip;

    const send = makeResendSender(resend, "this is not an address");
    let apiCalls = 0;
    const counting: SendFn = (k, r) => {
      apiCalls++;
      return send(k, r);
    };
    const result = await bisectAndSendBatch(counting, `spike-${randomUUID()}`, "chk_from", makeRecipients("badfrom", N));
    assert(apiCalls === 1, `Expected 1 API call, made ${apiCalls}: this error was treated as recipient-specific`);
    assert(result.failedRecipients.length === N, "Expected the whole chunk to fail");
    ok(`Real Resend rejected the bad sender in 1 call, no bisection. Reason: ${result.failedRecipients[0].reason}`);
  });

  // ---- 6. Real bisection + 422 replay (live) -------------------------------
  await runTest("[6/9] Real atomic 422 on a bad recipient, bisection, replay (live)", async () => {
    const skip = needsLive("RESEND_API_KEY", resend);
    if (skip || !resend) return skip;

    const send = makeResendSender(resend);
    const size = Math.max(N, 4);
    const badIndex = Math.floor(size / 3);
    const recipients = makeRecipients("live", size, badIndex);

    const probeKey = `ecx/spike-${randomUUID()}/probe`;
    const first = await send(probeKey, recipients);
    assert(!first.ok, "Resend ACCEPTED a batch with an invalid address: the atomic-rejection assumption is wrong");
    assert(first.recipientError, `Expected a recipient validation error, got: ${first.error}`);
    ok(`Whole batch rejected atomically: ${first.error}`);

    const replay = await send(probeKey, recipients);
    assert(!replay.ok, "Replaying a rejected batch with the same key unexpectedly succeeded");
    ok(`Replaying the rejected batch with the same key is also rejected${replay.error === first.error ? " (same error)" : ` (different error: ${replay.error})`}`);

    const result = await bisectAndSendBatch(send, `spike-${randomUUID()}`, "chk_live", recipients);
    assert(result.failedRecipients.length === 1, `Expected 1 failed recipient, got ${result.failedRecipients.length}`);
    assert(result.failedRecipients[0].id === `live_${badIndex + 1}`, `Wrong recipient isolated: ${result.failedRecipients[0].id}`);
    assert(result.successfulRecipients.length === size - 1, `Expected ${size - 1} successes`);
    ok(`Bisection isolated the bad address and sent ${size - 1} others in ${result.apiCallsMade} real API calls`);
  });

  // ---- 7. Latency (live) ---------------------------------------------------
  await runTest(`[7/9] Resend latency over ${LATENCY_SAMPLES} real ${N}-email batches, limit 15s (live)`, async () => {
    const skip = needsLive("RESEND_API_KEY", resend);
    if (skip || !resend) return skip;

    const send = makeResendSender(resend);
    const latencies: number[] = [];
    for (let i = 0; i < LATENCY_SAMPLES; i++) {
      const start = performance.now();
      const res = await send(`ecx/spike-lat-${randomUUID()}/chunk-${i}`, makeRecipients(`lat${i}`, N));
      latencies.push(performance.now() - start);
      assert(res.ok, `Latency batch ${i} failed: ${res.error}`);
      await sleep(600); // stay under Resend's default 2 req/s
    }
    const max = Math.max(...latencies);
    ok(`Max of ${LATENCY_SAMPLES} samples = ${max.toFixed(0)}ms (limit 15000ms)`);
    info(`Only ${LATENCY_SAMPLES} samples of ${N} emails: not a statistical p95, and 100-email batches are untested.`);
    assert(max < 15_000, `Max latency ${max.toFixed(0)}ms exceeds 15000ms`);
  });

  // ---- 8 & 9. Real QStash deliveries through a tunnel ----------------------
  const tunnelSkip = needsLive("QSTASH_TOKEN", qstash, true) ??
    (!SPIKE_TUNNEL_URL ? { skip: "SPIKE_TUNNEL_URL not set (see below)" } : undefined) ??
    (!spikeEnv.QSTASH_CURRENT_SIGNING_KEY ? { skip: "QSTASH_CURRENT_SIGNING_KEY not set" } : undefined);

  let tunnel: Awaited<ReturnType<typeof startTunnelServer>> | null = null;
  let preflightError: string | null = null;
  const base = SPIKE_TUNNEL_URL?.replace(/\/+$/, "") ?? "";
  // ngrok's free tier shows an HTML warning page to browser-like clients unless this header is sent
  const forwardHeaders = { "ngrok-skip-browser-warning": "true" };

  if (!tunnelSkip && qstash) {
    const receiver = new Receiver({
      currentSigningKey: spikeEnv.QSTASH_CURRENT_SIGNING_KEY!,
      nextSigningKey: spikeEnv.QSTASH_NEXT_SIGNING_KEY ?? spikeEnv.QSTASH_CURRENT_SIGNING_KEY!,
    });
    tunnel = await startTunnelServer(receiver, base, spikeEnv.SPIKE_TUNNEL_PORT);

    // Preflight: can the public URL reach this local server at all? (fails in 10s, not minutes)
    try {
      const res = await fetch(`${base}/spike/ping`, {
        headers: forwardHeaders,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      if (res.status !== 200 || text !== "pong") {
        preflightError =
          `Tunnel URL answered ${res.status} but not from our local server (got: ${text.slice(0, 80).replace(/\s+/g, " ")}). ` +
          `Make sure the tunnel forwards to port ${spikeEnv.SPIKE_TUNNEL_PORT}: \`ngrok http ${spikeEnv.SPIKE_TUNNEL_PORT}\`.`;
      }
    } catch (err) {
      preflightError = `Could not reach ${base} from this machine (${err instanceof Error ? err.message : err}). Is the tunnel running?`;
    }
  }

  // When a delivery never shows up, ask QStash what it saw (state + error per attempt)
  async function dumpQStashLogs(messageId: string): Promise<string> {
    if (!qstash) return "";
    try {
      const { logs } = await qstash.logs({ filter: { messageId } });
      if (!logs.length) return " QStash has no log entries for this message yet.";
      return " QStash logs: " + logs.map((l) => `${l.state}${l.error ? ` (${l.error})` : ""}`).join(" -> ");
    } catch (err) {
      return ` (could not read QStash logs: ${err instanceof Error ? err.message : err})`;
    }
  }

  try {
    await runTest("[8/9] A REAL QStash delivery passes our signature check (tunnel)", async () => {
      if (tunnelSkip || !tunnel || !qstash) return tunnelSkip ?? { skip: "tunnel server not started" };
      assert(!preflightError, preflightError ?? "");
      ok("Tunnel preflight: the public URL reaches our local server");
      const { state } = tunnel;

      const unsigned = await fetch(`http://localhost:${spikeEnv.SPIKE_TUNNEL_PORT}/spike/verify`, { method: "POST", body: "{}" });
      assert(unsigned.status === 401, `Unsigned request got ${unsigned.status}, expected 401`);
      state.verifyResults.length = 0;
      ok("Unsigned request to the local receiver is rejected with 401");

      const pub = await qstash.publishJSON({
        url: `${base}/spike/verify`,
        body: { chunkId: "spike", epoch: 1 },
        retries: 0,
        headers: forwardHeaders,
      });
      assert("messageId" in pub, "publish failed");
      const arrived = await waitFor(() => state.verifyResults.length > 0, 30_000);
      assert(arrived, "QStash never delivered the message." + (await dumpQStashLogs(pub.messageId)));
      assert(state.verifyResults[0] === true, "A real QStash signature FAILED verification: check signing keys and URL handling");
      ok("Real QStash-signed delivery verified by our Receiver (URL + body hash + key all match)");
    });

    await runTest("[9/9] Real retries, failure callback and 489 non-retryable (tunnel)", async () => {
      if (tunnelSkip || !tunnel || !qstash) return tunnelSkip ?? { skip: "tunnel server not started" };
      assert(!preflightError, preflightError ?? "");
      const { state } = tunnel;

      // Retries then failure callback
      const retries = 2;
      const retryMsg = await qstash.publishJSON({
        url: `${base}/spike/fail`,
        body: { t: "retry" },
        retries,
        retryDelay: "1000",
        failureCallback: `${base}/spike/failure-callback`,
        headers: forwardHeaders,
      });
      const called = await waitFor(() => state.failureCallbacks.length > 0, 120_000, 500);
      assert(
        called,
        `Failure callback never arrived (endpoint was hit ${state.failHits}x).` +
          ("messageId" in retryMsg ? await dumpQStashLogs(retryMsg.messageId) : "")
      );
      assert(state.failHits === retries + 1, `Expected ${retries + 1} attempts, saw ${state.failHits}`);
      ok(`retries=${retries} => ${state.failHits} attempts, then the failure callback fired once`);

      // 489 + header: stops retrying
      const cbBefore = state.failureCallbacks.length;
      await qstash.publishJSON({
        url: `${base}/spike/nonretry`,
        body: { t: "nonretry" },
        retries: 3,
        retryDelay: "1000",
        failureCallback: `${base}/spike/failure-callback`,
        headers: forwardHeaders,
      });
      await waitFor(() => state.nonRetryHits > 0, 30_000);
      await sleep(10_000); // long enough for any retry to have shown up
      assert(state.nonRetryHits === 1, `489 + Upstash-NonRetryable-Error was hit ${state.nonRetryHits}x: QStash retried`);
      ok("489 with Upstash-NonRetryable-Error: true => exactly 1 attempt, no retries");
      info(`Failure callback fired for the 489 message: ${state.failureCallbacks.length > cbBefore ? "YES (chunk-failed handler must tolerate paused campaigns)" : "no"}`);
    });
  } finally {
    await tunnel?.close();
  }

  // ---- Summary -------------------------------------------------------------
  const count = (s: Status) => results.filter((r) => r.status === s).length;
  const failed = count("FAIL");
  const skipped = results.filter((r) => r.status === "SKIP" && !r.note?.startsWith("deselected")).length;

  console.log("\n===============================================================");
  for (const r of results) console.log(`  ${r.status.padEnd(4)}  ${r.name}${r.note ? `  — ${r.note}` : ""}`);
  console.log(`\n  ${count("PASS")} passed, ${failed} failed, ${skipped} skipped`);
  console.log("\n  KNOWN GAPS (never covered by this spike):");
  console.log("   - A real 100-email Resend batch and a real 100-recipient bisection (needs >100 emails of quota)");
  console.log("   - A real Resend 429 (only simulated)");
  console.log("   - Upstash-Timeout is accepted but not readable back");
  console.log("===============================================================");

  if (failed > 0) {
    console.error("⛔ NO-GO: fix the failing checks before building production routes.\n");
    process.exit(1);
  }
  if (skipped > 0) {
    console.warn("⚠️  INCOMPLETE: some checks were skipped, so they are NOT verified.");
    if (!LIVE) console.warn("   Run `npm run test:spike:live` for the live checks.");
    if (LIVE && !SPIKE_TUNNEL_URL) {
      console.warn(`   For tests 8-9: run a tunnel (e.g. \`ngrok http ${spikeEnv.SPIKE_TUNNEL_PORT}\`) and set SPIKE_TUNNEL_URL.`);
    }
    process.exit(2);
  }
  console.log("✅ GO (apart from the known gaps above).\n");
  process.exit(0);
}

runPhase1Spike().catch((err) => {
  console.error("Spike crashed:", err);
  process.exit(1);
});
