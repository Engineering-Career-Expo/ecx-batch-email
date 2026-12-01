# Review — Cryptographic Middlewares plan (Ismail / `apps/api/src/api/middlewares/`)

## Context

The pasted plan covers Ismail's first deliverable: the three authentication mechanisms guarding the three route
classes, plus the Phase 0 work (app factory, raw-body handling, deps, env) needed before any of it is testable.

Every factual claim in it checks out against the repo: `index.ts` is a 16-line stub that never imports the config
layer; `middlewares/` and `routes/` are `.gitkeep`-only; `node_modules` has never been installed; `@types/express@^5`
sits against `express@^4.21.2`; `svix@^1.60.0` is installed and unused; `compose.yaml` and `.env.example` disagree on
credentials; and `DISPATCH_STATUS_CODES.CAMPAIGN_PAUSED_OR_CANCELLED: 489` does contradict
[DISPATCH_FLOW.md](docs/DISPATCH_FLOW.md) §3, which returns **200** for paused/cancelled and reserves 489 for Resend
409 and unresolved bisection.

The architecture is sound. Below is what it gets wrong, what it leaves out, and — where it defers to the team — what
the project documents already decide. Four items will break production or stop the test suite from booting.

---

## 1. Blocking — fix before writing middleware code

### 1.1 `requireAuth` must not be mounted on the `/api/v1` prefix
Not a style point: **PRD §9.5 states it directly** — "bearer authentication on all `/api/v1` routes *except the
webhook receiver (Svix-signed) and the public unsubscribe endpoint (signed token)*". Both live under `/api/v1`, so
`app.use('/api/v1', requireAuth)` violates the PRD and breaks one-click unsubscribe from every mail client.
**Fix:** mount `requireAuth` per-router, never on the prefix. Same for the rate limiter and `/health`
([constants.ts:53-63](apps/api/src/config/constants.ts#L53-L63)).

### 1.2 One canonical callback URL, shared by publisher and verifier
The plan builds the verification URL as `env.INTERNAL_API_BASE_URL + req.originalUrl`, while Divine's publisher builds
the destination independently. One character of drift and **every job 401s in production**. PRD §7.2 already settles
the intent — a single variable, `APP_BASE_URL`, "Public HTTPS base URL QStash calls back to" — but the code shipped
`INTERNAL_API_BASE_URL` instead, and nothing normalises it. Three live divergence risks:
- `req.originalUrl` **includes the query string**; the spike verifies against a path-only URL
  ([phase1-qstash-spike.ts:279](apps/api/tests/spikes/phase1-qstash-spike.ts#L279) strips `?…` before
  [:285](apps/api/tests/spikes/phase1-qstash-spike.ts#L285)). It passed only because those URLs carry no query.
- No trailing-slash normalisation ([env.ts:24](apps/api/src/config/env.ts#L24)) — `https://api.ecx.com.ng/` yields
  `…ng//internal/jobs/send-chunk`.
- The production fallback is `http://localhost:${PORT}` ([env.ts:48](apps/api/src/config/env.ts#L48)); an `http://`
  value where QStash was given `https://` fails the URL match silently.

**Fix — three one-liners, no shared builder needed:**
```ts
// env.ts transform: a pasted dashboard URL ending in "/" produces a double slash
APP_BASE_URL: (val.APP_BASE_URL ?? `http://localhost:${val.PORT}`).replace(/\/+$/, '')

// env.ts superRefine, beside the existing localhost check
if (!val.APP_BASE_URL.startsWith("https://")) ctx.addIssue({ ... })   // production only

// qstash-verify.ts: req.path stops at the "?", req.originalUrl does not
const url = `${env.APP_BASE_URL}${req.path}`;
```
Rename the variable to `APP_BASE_URL` per PRD §7.2 while in the file. Contract 3 with Divine then only needs both
sides to agree the base URL env var — the string construction can no longer diverge.

### 1.3 `env.ts` throws at import time, so Vitest cannot boot
[env.ts:53-61](apps/api/src/config/env.ts#L53-L61) parses and throws at module load, and `DATABASE_URL`,
`QSTASH_TOKEN`, both signing keys, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` and a 32-char `API_SECRET_KEY` are all
required. `import { createApp }` pulls that in transitively, so **every integration test in the plan's verification
section dies before its first assertion**.
**Fix (Phase 0):** a committed `.env.test` of dummy-but-valid values, loaded via a Vitest `setupFiles` entry. Do not
relax the schema — fail-fast is correct and PRD §9.1 depends on it.

### 1.4 CORS and `trust proxy` are missing from Phase 0
PRD §7.1 puts `apps/web` on static/CDN hosting and `apps/api` on serverless functions — **different origins in
production**, and `:5173` → `:4000` in development. Without `cors`, every call Adekanye writes fails and will look
like an auth bug. Separately, `app.set('trust proxy', 1)` must be set before any IP-keyed limit, or `req.ip` is the
proxy's address and the login limiter throttles all users as one.

---

## 2. Corrections to decisions the plan already made

**Express 4 does not forward async rejections.** Every handler here is `async`; a throw inside one never reaches
`error-handler.ts` — the request hangs until timeout. Express 5 fixed this; they are on 4.21.2. Add an
`asyncHandler(fn)` wrapper in `src/lib/` and require it on every route, or add `express-async-errors`. The error
handler also takes **4 arguments** and must be registered **after** all routers.

**JWT claims duplicate the DB lookup.** The plan puts `role` and `tracks` in the token *and* loads the user row to
check `tokenVersion`/`isActive` — two sources of truth that disagree after a role change mid-token. Keep the lookup
(revocation needs it, per [DATABASE_SCHEMA.md:72](docs/DATABASE_SCHEMA.md)) and cut the token to `sub`, `tv`, `iat`,
`exp`.

**`argon2` is a native build.** On Windows dev machines it wants build tools; it is awkward on serverless. Use
`@node-rs/argon2` (prebuilt N-API, same algorithm). The schema says "Argon2/bcrypt"
([DATABASE_SCHEMA.md:70](docs/DATABASE_SCHEMA.md)) — the binding is an implementation detail, the algorithm is not.
This matters now because `npm install` has never been run; the first teammate to try is the one who finds out.

**Unsubscribe — the docs are more specific than the plan.**
[DISPATCH_FLOW.md:182-183](docs/DISPATCH_FLOW.md#L182-L183) fixes the shape:
`List-Unsubscribe: <https://api.ecx.com.ng/api/v1/unsubscribe?token=…>` plus
`List-Unsubscribe-Post: List-Unsubscribe=One-Click`. So the token is a **query parameter**, and that same URL must
accept **POST** with no bearer and no CSRF, idempotently. [DATABASE_SCHEMA.md:38](docs/DATABASE_SCHEMA.md) fixes the
mechanism: **stateless HMAC**, and a recorded unsubscribe becomes a `suppression_list` row with reason `UNSUBSCRIBE`.
Bind the token to `recipient_id` + `campaign_id` and compare with `crypto.timingSafeEqual`.

**489 — rename the constant, don't just change its value.** `CAMPAIGN_PAUSED_OR_CANCELLED` is itself the trap.
Replace with `NON_RETRYABLE: 489` (Resend 409 / unresolved bisection) and `PAUSED_OR_CANCELLED_ACK: 200`. The 489
response must carry `Upstash-NonRetryable-Error: true`, proven at
[phase1-qstash-spike.ts:298](apps/api/tests/spikes/phase1-qstash-spike.ts#L298).

**Raw-body ordering is right; parser errors are unhandled.** Scoped-raw-then-global-json works (body-parser
short-circuits on `req._body`). But a 413 or malformed-body error from `express.raw` throws *before* the verifier and
returns 413/400 to QStash, which treats it as a failure and retries. Map them explicitly, in `error-handler.ts`:
- On `/internal/jobs/*` → **489 + `Upstash-NonRetryable-Error: true`**, logged. A body that cannot be read can never
  be signature-verified or processed, so retrying is pointless; job payloads are IDs only (PRD §9.3), so an oversized
  body means a publisher bug or a forged request. 489 stops the retries and fires the failure callback, which is the
  outcome an operator needs. No information leaks: the request was never going to verify either way.
- On `/api/v1/webhooks/*` → **400**, matching the Svix rejection path.

**`clockTolerance` on the Receiver.** QStash signature tokens carry `iat`/`nbf`/`exp`; serverless clock drift can
reject valid deliveries. The option name is unverifiable from the repo (no `node_modules`), so it is a task in build
step 2 below, not a claim: read the installed SDK's typings and set a small tolerance explicitly rather than
inheriting the default.

**Rate-limit keying.** `/auth/login` keys on `email + IP`, not IP alone, or one office NAT locks out the whole team.

---

## 3. Scope changes

**Pull in: the `suppression_list` schema ask.** The plan files this under "flag, don't fix", but it is load-bearing
for Ismail's own `DELETE /api/v1/suppression` (PRD §6.3.5) *and* for Divine's send-time recheck, which
[DISPATCH_FLOW.md](docs/DISPATCH_FLOW.md) §3 step 6 defines as filtering `removed_at IS NULL`. The implemented table
has no `removed_at`/`removed_by`, and `email` carries a **plain** `.unique()` where the design calls for
`UNIQUE(email) WHERE removed_at IS NULL` — so once an address is removed it can never be re-suppressed. Raise with
Mary in Phase 0: the schema doc's §6 migration note says table shapes are cheapest to settle in the first migration.

**Pull in: the dead dependencies.** `bullmq`, `ioredis`, `pg` (unused — `postgres` is the live driver), the `worker`
script pointing at a nonexistent file, and the `redis` service in `compose.yaml` all belong to the v1.1 architecture
that PRD v2 §0 removed. Phase 0 is the *first ever* `npm install`; dropping them costs one line each.

**Downgrade: `webhook_events`.** The plan calls the surrogate `id` PK "drift". It is naming only —
`event_id text NOT NULL UNIQUE` gives the identical `ON CONFLICT DO NOTHING` guarantee that `svix_id` as PK would.
Not worth a migration.

**Resolved: `campaigns.track_id` exists.** [schema.ts:64](apps/api/src/db/schema.ts#L64) has it, so
`requireTrackScope` has a column to read (the schema *doc* omits it; the implementation is ahead). It is nullable with
`ON DELETE SET NULL`, so state the rule in `permissions.ts`: **NULL track ⇒ TRACK_LEAD denied, ADMIN/CHAIRPERSON
allowed.**

---

## 4. What the plan gets right (verified — keep as-is)

Scoped `express.raw` over the `express.json({ verify })` hack, and the ordering works. Reusing the spike's proven
`Receiver.verify({ signature, body, url })` contract
([:395-434](apps/api/tests/spikes/phase1-qstash-spike.ts#L395-L434)) instead of hand-rolling HMAC. Refusing
Host-header-derived URLs. Letting the Svix SDK own its ±5min tolerance, with duplicate suppression at the
`webhook_events` ledger. RBAC as a data matrix. Shipping `qstash-verify.ts` to Divine before the rest is finished.
The `@types/express` pin, and the compose/`.env.example` credential mismatch — both confirmed.

---

## 5. Settled by the docs (not open questions)

| Question | Answer | Source |
| :--- | :--- | :--- |
| Which `/api/v1` routes skip bearer auth? | The Svix webhook receiver and the public unsubscribe endpoint. Nothing else. | PRD §9.5 |
| Token format? | Self-contained signed token (JWT/session) carrying `token_version`; incrementing it revokes every session. No `api_tokens` table. | DATABASE_SCHEMA.md:344, :72 |
| Local passwords or external IdP? | **Local.** `routes/v1/auth.ts` is specified as "Login, session verification, token revocation", `password_hash` is "Argon2/bcrypt if ECX manages local credentials", and §7.2 lists no IdP/OAuth variables. `external_auth_id` stays an unused escape hatch. | OWNERSHIP §2 tree, DATABASE_SCHEMA.md:70-71, PRD §7.2 |
| Unsubscribe token mechanism? | Stateless **HMAC**, token in a query parameter, endpoint answers one-click **POST**, result is a `suppression_list` row with reason `UNSUBSCRIBE`. | DATABASE_SCHEMA.md:38, DISPATCH_FLOW.md:182-183 |
| Callback base URL? | One variable for both publisher and verifier: `APP_BASE_URL`, "public HTTPS base URL QStash calls back to". | PRD §7.2 |
| Rejection logging on `/internal/jobs/*`? | Required — "Unsigned or invalid requests are rejected **and logged**", signature verification only, no bearer. | PRD §9.2 |
| Who owns `config/*`? | Divine. `middlewares/*`, `routes/v1/*`, `services/webhooks/*`, `tests/integration/*` are Ismail's. `src/index.ts` is unassigned; the new `src/api/app.ts` falls inside Ismail's HTTP layer. | OWNERSHIP §3.1, §3.3 |

## 6. Not in the docs — decided here, to be recorded in the PR

1. **Unsubscribe tokens do not expire.** They live in inboxes indefinitely, and PRD §9.5 requires unsubscribe be
   "instant and frictionless" — an expired link is neither, and is a compliance problem. Revocation is by rotating
   `UNSUBSCRIBE_TOKEN_SECRET`.
2. **Bearer TTL 8h, no refresh rotation.** Matches a working session for an internal dashboard; `token_version` is
   the documented revocation path.
3. **Rate limiting on managed Upstash Redis.** The v2 axiom bans *self-hosted* Redis, not managed; the team already
   has an Upstash account for QStash, so this is a database in an existing dashboard, not a new vendor. In-memory is
   incorrect on serverless (per-instance counters) and a Postgres-backed limiter would need a table from Mary, which
   blocks. Add `UPSTASH_REDIS_REST_URL` / `_TOKEN` to the PRD §7.2 config table in the same PR.
4. **CORS from an explicit `WEB_ORIGINS` allowlist**, credentials off (bearer, not cookies). Add to §7.2.
5. **Cross-owner edits — Ismail makes them, Divine reviews at PR.** The ownership doc says "single-point
   **accountability**" (§3) and sets out the contracts "to enable parallel development **without blocking**" (§4).
   It contains no rule against editing another member's file, and no branch/review process at all; in practice the
   team already merges through pull requests, which is where Divine sees them. So adding `JWT_SECRET` to `env.ts` or
   deleting `bullmq` is not something to wait on. The **489 constant** is no exception either — `DISPATCH_FLOW.md`
   §3 step 3 already states 200 for paused/cancelled, so correcting it is code catching up to the spec, not a
   proposal. Note it in the PR description and tell Divine directly, for one reason only: the Phase 1 spike was
   written against the old constant ([phase1-qstash-spike.ts:741](apps/api/tests/spikes/phase1-qstash-spike.ts#L741)
   logs "chunk-failed handler must tolerate paused campaigns"), so that assumption may have carried into his
   `send-chunk` handler.

---

## 7. Revised build order

0. **Phase 0+** — app factory / entrypoint split; scoped raw body + parser-error handling; **CORS + trust proxy**;
   `.env.test` + Vitest setup; `asyncHandler`; deps in **and dead deps out**; env additions with trailing-slash
   normalisation and the production https check; `APP_BASE_URL` naming reconcile; `constants.ts` status-code rename;
   compose/env credential reconcile. In parallel, non-blocking: Appendix A to Mary.
1. `logger.ts` → `error-handler.ts` (registered last, 4-arg, 489 + `Upstash-NonRetryable-Error`).
2. `qstash-verify.ts` + rejection tests → **hand to Divine here**, confirming he builds the destination URL from the
   same `APP_BASE_URL`.
   First task in this step: open the installed `@upstash/qstash` typings, confirm the Receiver's clock-tolerance
   option, and set it explicitly.
3. `tokens.ts` → `permissions.ts` → `auth.ts`.
4. `svix-verify.ts`.
5. `rate-limiter.ts` on `/auth/login` (email+IP) and `/dispatch`.

## 8. Verification

```
npm install
docker compose up -d                              # after the credential reconcile
npm --prefix apps/api run typecheck:tests
npm --prefix apps/api test
npm --prefix apps/api run test:spike:tunnel       # optional: real QStash signatures end-to-end
```

The plan's eight integration tests all stand (the first is mandated by PRD §6.3.3). Add four:

- A **valid, replayed** QStash signature is **accepted** — replay defence is idempotency layers 2–4, not the
  middleware. Assert it so nobody later "hardens" this and breaks QStash retries.
- `POST /api/v1/unsubscribe?token=…` with **no bearer** → 200, and twice → still 200 (idempotent), landing one
  `suppression_list` row with reason `UNSUBSCRIBE`.
- `POST /api/v1/webhooks/resend` with valid Svix headers and no bearer → 2xx (guards against 1.1 regressing).
- An async handler that throws → reaches the error handler instead of hanging.

---

## 9. Outstanding dependencies

Only one, and its change is written out in Appendix A rather than left as a request: the `suppression_list`
migration, in Mary's area. It does not block the three middlewares — `auth.ts`, `qstash-verify.ts` and
`svix-verify.ts` need nothing from it. It gates `DELETE /api/v1/suppression` (Ismail, later deliverable) and
Divine's send-time recheck.

Nothing in the repo has been changed yet. This document is a review of Ismail's plan plus the corrected version of
it; his original is still the fuller description of the middleware internals, and the two should be merged before
work starts.

---

## Appendix A — `suppression_list` migration (for Mary to review)

**Why.** `DATABASE_SCHEMA.md` §3.9 specifies soft removal: "Keeps evidence that an address was once suppressed and
when it was lifted, replacing an audit log for this sensitive action." The table as built has nowhere to record it,
so `DELETE /api/v1/suppression` can only hard-delete. `DISPATCH_FLOW.md` §3 step 6 also filters `removed_at IS NULL`
in the send-time recheck, a column that does not exist.

**The second bug.** [0000_lush_hawkeye.sql:62](apps/api/src/db/migrations/0000_lush_hawkeye.sql#L62) carries
`CONSTRAINT "suppression_list_email_unique" UNIQUE("email")`. With soft removal a removed row keeps occupying that
slot, so the next hard bounce to the same address fails with a unique violation and the address can never be
re-suppressed. It must become a **partial** unique index.

**`schema.ts`** — add two imports (`uniqueIndex` from `drizzle-orm/pg-core`, `sql` from `drizzle-orm`):

```ts
export const suppressionList = pgTable('suppression_list', {
  id:            uuid('id').primaryKey().defaultRandom(),
  email:         text('email').notNull(),            // .unique() removed — see index below
  reason:        suppressionReasonEnum('reason').notNull(),
  sourceEventId: text('source_event_id'),
  notes:         text('notes'),
  createdBy:     uuid('created_by').references(() => users.id),   // set for MANUAL adds, NULL for automatic
  removedAt:     timestamp('removed_at', { withTimezone: true }),
  removedBy:     uuid('removed_by').references(() => users.id),
  createdAt:     timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  activeEmailUnique: uniqueIndex('suppression_list_email_active_unique')
    .on(t.email)
    .where(sql`${t.removedAt} IS NULL`),
}));
```

**Migration 0001** — `drizzle-kit generate` should emit roughly:

```sql
ALTER TABLE "suppression_list" DROP CONSTRAINT "suppression_list_email_unique";
ALTER TABLE "suppression_list" ADD COLUMN "created_by" uuid;
ALTER TABLE "suppression_list" ADD COLUMN "removed_at" timestamp with time zone;
ALTER TABLE "suppression_list" ADD COLUMN "removed_by" uuid;
CREATE UNIQUE INDEX "suppression_list_email_active_unique"
  ON "suppression_list" ("email") WHERE "removed_at" IS NULL;
```

Safe on existing data: all three columns are nullable, and every current row has `removed_at IS NULL`, so the partial
index covers exactly the rows the old constraint did.

**Scripts.** `apps/api/package.json` has no `db:generate` / `db:migrate` ([drizzle.config.ts](apps/api/drizzle.config.ts)
exists and is correct), so add:

```json
"db:generate": "drizzle-kit generate",
"db:migrate":  "drizzle-kit migrate"
```

**Application rules this unlocks** (Ismail's side, once the migration lands):

- `DELETE /api/v1/suppression/:id` is an UPDATE, never a DELETE:
  `SET removed_at = now(), removed_by = $actor WHERE id = $id AND removed_at IS NULL`. **ADMIN only** —
  `DATABASE_SCHEMA.md` §2: "only ADMIN may remove suppression rows".
- Every upload-time and send-time check filters `removed_at IS NULL`.
- Webhook auto-suppression must name the partial index's predicate in its conflict target, or the insert errors
  instead of being ignored: `ON CONFLICT (email) WHERE removed_at IS NULL DO NOTHING`
  (drizzle: `.onConflictDoNothing({ target: t.email, targetWhere: sql\`removed_at IS NULL\` })`).
