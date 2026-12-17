# ECX 7.0 Batch Email Service — Product Requirements Document (PRD)

**Version:** 2.0 — Serverless Queue Architecture (Upstash QStash)  
**Date:** November 12, 2026 (Africa/Lagos)  
**Supersedes:** v1.1 (November 9, 2026)  
**Product Owner:** Eyitayo Obembe, ECX 7.0 Development Team Lead  
**Project Lead:** Divine Valentine Owai, Distributed Systems & Email Lead  
**Engineers Assigned:** Mary Adelaja, Ismail Olaiwon, Divine Valentine Owai (also Dynamic Templating from 2 December 2026), Kenzy (Frontend, from 2 December 2026)  
**Ownership Revised:** 2 December 2026. Eyitayo Obembe steps back to Product Owner only; templating moves to Divine, and Kenzy joins as frontend owner (Section 6).  
**File Location:** `ECX-Batch-Email-PRD-v2.md`  

---

## 0. What Changed in v2.0 (Read This First)

v1.1 specified **Redis + BullMQ** running in a long-lived Node.js worker process. That design requires an always-on host (the role the AWS EC2 instance was filling) plus a Redis instance, a Docker Compose stack to operate, and someone to patch and monitor all of it.

v2.0 replaces that with **Upstash QStash**, an HTTP-based queue. QStash holds the messages and calls our API over HTTPS when each one is due. Nothing in the system needs to stay running between campaigns.

| Area | v1.1 | v2.0 |
| :--- | :--- | :--- |
| Queue | Redis + BullMQ | **Upstash QStash** (HTTP push delivery) |
| Compute | Always-on Node worker on a VM, Docker Compose | **Stateless serverless HTTP handlers** (no VM, no containers to run in production) |
| Unit of work | 1 job per recipient | **1 job per chunk of up to 100 recipients**, sent via Resend's batch endpoint |
| Rate limiting | BullMQ limiter (`max: 10`/s) | **QStash flow control** key (`rate` + `parallelism`) |
| Retries / backoff | BullMQ `attempts` / `backoff` | **QStash retries**, custom retry delay, `Retry-After`, non-retryable (489) responses |
| Dead-letter queue | `email-dispatch-dlq` (BullMQ) | **QStash DLQ + failure callback** mirrored into Postgres |
| Duplicate prevention | BullMQ deterministic `jobId` | **Three layers:** QStash dedup ID, Postgres claim/lease, Resend `Idempotency-Key` |
| Pause / Resume / Cancel | Pause the BullMQ queue | **Campaign-state gate in Postgres**, checked by every handler; re-publish on resume |
| Redis | Required | **Removed** as a queue and worker dependency. A managed, HTTP-based **Upstash Redis** is used only as the shared counter for public API rate limiting (Section 9, item 7); nothing is self-hosted |
| PostgreSQL | Self-hosted via Compose | **Managed serverless Postgres with connection pooling** |
| Live telemetry | Implied real-time | **Short-interval polling** (no long-lived connections) |

**Design principle:** *QStash is the courier and the clock. Postgres is the source of truth.* QStash never holds anything we cannot rebuild from the database.

> **Assumption noted:** v1.1 did not name its hosting target. It is assumed that the EC2 instance existed to run the BullMQ worker, Redis, and Docker Compose stack. If EC2 was also used for something else (for example the API or the dashboard), those pieces move to the serverless host described in Section 7.

---

## 1. Executive Summary & Context

### 1.1 Background & The "Why"
In previous editions of the Engineering Career Expo (ECX), mass communications (application receipts, interview invitations, onboarding notices, event broadcasts) were managed either manually or via brittle Gmail API schedulers. In the ECX 6.0 handover, outgoing Lead Teslim Sadiq identified this as the single largest operational friction point for the organization: chairpersons and track leads were forced to spend hours manually copying and sending individual emails or dealing with crashed mail merges that hit Google daily sending limits.

His explicit handover recommendation was:
> *"I believe you should jump on this. It makes the work of the chairpersons easy cos they don't have to manually send hundreds of mails. Should be your top priority project."*

### 1.2 Mission Statement
The **ECX Batch Email Service** is a decoupled, fault-tolerant, high-throughput email broadcast and transactional delivery system with **no always-on servers to operate**. It features a modern, accessible web dashboard built with **React, Tailwind CSS, and shadcn/ui** for chairpersons and track leads, backed by a stateless API and a managed queue (QStash) that ingests multi-track spreadsheets, validates and deduplicates recipients, compiles dynamic track-branded HTML templates, and dispatches bulk email through rate-limited, retried, idempotent batch jobs with delivery, bounce, and complaint tracking.

### 1.3 Key Architectural Decisions
1. **Frontend Dashboard (shadcn/ui & Tailwind CSS):** Unchanged. `apps/web` is deployed as a static/CDN-hosted app.
2. **Email Service Provider (ESP):** **Resend API**, now using the **batch endpoint** (`POST /emails/batch`, up to 100 distinct emails per request) as the default send path. The provider abstraction layer remains so that swapping to AWS SES only requires a new transport adapter.
3. **DNS & Deliverability Strategy:** Unchanged. Production broadcasts under `@ecx.com.ng` unlock once SPF, DKIM, and DMARC (`v=DMARC1; p=none`) are configured on GO54.
4. **Queue Architecture:** **Upstash QStash** replaces Redis + BullMQ. QStash provides publish, delayed delivery, retries with backoff, deduplication IDs, flow control (rate and parallelism per key), a dead-letter queue, failure callbacks, and signed deliveries.
5. **Compute:** `apps/api` is a **stateless TypeScript HTTP application** with two route classes: public control-plane routes (`/api/v1/*`, bearer auth) and internal job routes (`/internal/jobs/*`, QStash signature only). Any host that offers public HTTPS endpoints and sufficient function duration works; Section 7 gives a recommendation.
6. **Data Persistence:** PostgreSQL with Drizzle ORM remains the system of record, hosted as a **managed, pooled, serverless-friendly Postgres**. Chunk state, recipient state, and counters live here, not in the queue.
7. **Payload hygiene:** QStash messages contain **IDs only** (`campaignId`, `chunkId`). No recipient email addresses or template bodies pass through the queue provider.

---

## 2. Goals & Success Metrics

### 2.1 Core Objectives
1. **Zero Technical Barriers for Chairpersons:** Unchanged. Dispatch multi-track broadcasts from the dashboard without touching code, curl, or Postman.
2. **Zero Google Account Penalties:** Unchanged.
3. **No Duplicates, No Dropped Work (reworded):** QStash is **at-least-once**, so duplicate *deliveries* of a job are expected and must be harmless. The system guarantees that a recipient is emailed at most once per campaign through layered idempotency (Section 3.4), and that no queued work is lost if any component restarts.
4. **Provider Limit Adherence:** Honor Resend's account rate limit via QStash flow control, and reduce the number of API calls through batching.
5. **Automated Hygiene (Suppression):** Unchanged. Hard bounces and complaints are captured by webhook into the suppression table, and suppression is **re-checked at send time**, not only at upload time.
6. **Clear Operational Visibility:** Real-time campaign statistics (polled), including a new "chunks needing attention" indicator.
7. **No Servers to Run (new):** No VM, no self-hosted Redis, no Docker in production. Recovery from any component failure requires no manual database surgery.

### 2.2 Success Metrics
* **Chairperson Usability:** Under 3 minutes from upload to launch (unchanged).
* **Throughput:** 1,000 personalized emails dispatched in under 5 minutes (unchanged target). *Note:* at Resend's default of 2 requests/second, one-email-per-request needs about 8.3 minutes per 1,000 emails, which misses this target. Batching 100 emails per request is what makes the target comfortable (about 10 requests per 1,000 emails). To be confirmed in the load test.
* **Idempotency Guarantee:** 0 duplicate emails in the fault-injection suite (handler killed after Resend accepted the batch but before the DB commit; duplicate QStash deliveries; concurrent deliveries of the same chunk).
* **Bounce Rate Target:** Below 2% (unchanged).
* **Failure Recovery:** 0 manual database interventions to recover from handler crashes, QStash redelivery, or a QStash/Resend outage once the outage ends.
* **Handler Performance:** p95 `send-chunk` duration under 15 seconds (chunk of 100, including cold start).
* **Pause Responsiveness:** After Pause is pressed, at most the chunks already in flight complete; no new chunk begins sending.
* **Ops Footprint:** 0 always-on servers owned by the team.

---

## 3. System Architecture & High-Level Flow

```
[ Chairperson / Track Lead ]
          │
          │ 1. Web Dashboard (React + Tailwind + shadcn/ui, CDN-hosted)
          ▼
   ┌──────────────────────────────────────────────────────────┐
   │              FRONTEND DASHBOARD (apps/web)               │
   │  • Drag-and-drop upload      • Template live preview     │
   │  • Test-send modal           • Polled delivery telemetry │
   └────────────────────────┬─────────────────────────────────┘
                            │ 2. Authenticated REST (bearer)
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │        apps/api  —  PUBLIC ROUTES  (/api/v1/*)           │
   │  • Campaign CRUD  • Upload + ingestion  • Dispatch       │
   │  • Pause/Resume/Cancel  • Suppression  • Webhook receiver│
   └───────────┬──────────────────────────────┬───────────────┘
               │ 3. Plan chunks (TX)          │ 4. Batch-publish chunk IDs
               ▼                              ▼
   ┌─────────────────────┐        ┌──────────────────────────────┐
   │  POSTGRESQL (pooled) │◄──────│  UPSTASH QSTASH              │
   │  system of record    │       │  • Dedup IDs  • Retries      │
   │  campaigns, chunks,  │       │  • Flow control (rate/par.)  │
   │  recipients,         │       │  • DLQ  • Failure callbacks  │
   │  suppression, events │       └──────────────┬───────────────┘
   └──────────▲───────────┘                      │ 5. Signed HTTPS POST per chunk
              │                                  ▼
              │            ┌──────────────────────────────────────┐
              │            │ apps/api — INTERNAL ROUTES           │
              └────────────│  /internal/jobs/send-chunk           │
                 6. claim, │  /internal/jobs/chunk-failed         │
                 commit    │  /internal/jobs/watchdog             │
                           │  (QStash signature required)         │
                           └───────┬─────────────────▲────────────┘
                                   │ 7. render       │
                                   ▼                 │
                        ┌──────────────────┐         │
                        │ TEMPLATE ENGINE  │         │
                        │ Handlebars (MJML │         │
                        │ precompiled)     │         │
                        └────────┬─────────┘         │
                                 │ 8. POST /emails/batch (Idempotency-Key)
                                 ▼                   │
                        ┌──────────────────┐         │
                        │   RESEND API     │         │
                        └────────┬─────────┘         │
                                 ▼                   │
                         [ Recipient Inboxes ]       │
                                 │ 9. Webhooks (Svix-signed)
                                 └───────────────────┘ → /api/v1/webhooks/resend
```

### 3.1 How QStash Fits: Capability Mapping

| Need | v1.1 mechanism | v2.0 mechanism |
| :--- | :--- | :--- |
| Durable job storage | Redis (self-run) | QStash stores published messages and delivers them to our HTTPS endpoint |
| Worker process | Long-lived BullMQ `Worker` | Stateless route handler invoked once per message |
| Throttle to Resend limit | `limiter: { max: 10, duration: 1000 }` | `Upstash-Flow-Control-Key: resend-global` with `Upstash-Flow-Control-Value: rate=2,period=1s,parallelism=3` (values from config) |
| Worker concurrency | `concurrency: 5` | Flow-control `parallelism` |
| Retries / backoff | `attempts: 4`, exponential 3 s | `Upstash-Retries` and `Upstash-Retry-Delay` (for example `max(2000, pow(2, retried) * 2000)`); handler can override with `Retry-After` on 429 |
| Non-retryable errors | Throw `UnrecoverableError` | Return **HTTP 489** with `Upstash-NonRetryable-Error: true` |
| Dead-letter queue | Separate BullMQ queue | QStash DLQ (inspect and retry from console/API) plus a **failure callback** that records final failure in Postgres |
| Deterministic job ID | `jobId` string | `Upstash-Deduplication-Id` on publish |
| Cron / recovery sweeps | Not specified | Self-rescheduling delayed **watchdog** message plus one low-frequency QStash Schedule |
| Emergency stop-all | Stop the worker | **Pause the `resend-global` flow-control key** (holds all delivery without losing messages) |
| Authenticating the caller | Not applicable (in-process) | `Upstash-Signature` JWT verified with current and next signing keys |
| Send later (optional) | Delayed jobs | Delayed delivery (`Upstash-Delay` / `Upstash-Not-Before`; max delay depends on plan) |

### 3.2 Dispatch Lifecycle

```mermaid
sequenceDiagram
    participant UI as Web Dashboard
    participant API as API (public routes)
    participant DB as Postgres
    participant Q as QStash
    participant H as send-chunk handler
    participant R as Resend

    UI->>API: POST /campaigns/:id/dispatch
    API->>DB: TX: validate, plan chunks, status = SENDING
    API->>Q: publish watchdog (delayed) + batch-publish chunk IDs
    API->>DB: store qstash_message_id, chunks = QUEUED
    API-->>UI: 202 Accepted (chunk count, ETA)
    loop each chunk, paced by flow control
        Q->>H: signed POST /internal/jobs/send-chunk
        H->>DB: gate on campaign state, claim lease, freeze send set
        H->>R: POST /emails/batch (Idempotency-Key)
        R-->>H: 200 + message IDs
        H->>DB: TX: recipients SENT, chunk SENT, counters
        H-->>Q: 200 OK
    end
    R-->>API: webhooks (delivered / bounced / complained)
    API->>DB: idempotent status update + auto-suppression
```

**Step detail**

1. **Dispatch preconditions** (`POST /campaigns/:id/dispatch`): campaign is `DRAFT`, at least one valid recipient, a successful test-send is recorded, and the DNS release gate is satisfied for production sender domains.
2. **Chunk planning (single DB transaction):** select `PENDING`, non-suppressed recipients in stable order; split into chunks of `CHUNK_SIZE` (default and maximum 100, Resend's batch limit); insert `dispatch_chunks` rows (`PLANNED`) with a unique `(campaign_id, chunk_index)`; set campaign `SENDING`.
3. **Publish:** use QStash batch publish. Each message:
   * Destination: `{APP_BASE_URL}/internal/jobs/send-chunk`
   * Body: `{ "campaignId": ..., "chunkId": ... }` (IDs only)
   * `Upstash-Deduplication-Id: chunk_{chunkId}_e{epoch}`
   * `Upstash-Flow-Control-Key: resend-global`, `Upstash-Flow-Control-Value: rate=2,period=1s,parallelism=3`
   * `Upstash-Retries`, `Upstash-Retry-Delay`, `Upstash-Timeout` per config
   * `Upstash-Failure-Callback: {APP_BASE_URL}/internal/jobs/chunk-failed`
   * Persist the returned QStash message ID on the chunk and set `QUEUED`.
4. **Publish failure:** if publishing fails part-way, the endpoint returns an error, chunks remain `PLANNED`, and the dashboard shows "Dispatch incomplete: Retry". Calling dispatch again (or the watchdog) re-publishes only `PLANNED` chunks; dedup IDs make this safe.
5. **Watchdog:** dispatch also publishes a delayed `/internal/jobs/watchdog` message for the campaign. While the campaign is `SENDING`, the watchdog repairs stuck chunks (Section 3.5) and re-publishes itself with a delay; it stops when the campaign reaches a terminal state. Because it only exists while a campaign is active, it adds no idle message cost. One hourly QStash Schedule acts as a safety net for campaigns whose watchdog was never created.

### 3.3 `send-chunk` Handler Contract

Every step below is idempotent so that duplicate or concurrent QStash deliveries are harmless.

1. **Verify signature** (raw request body, current and next signing keys, expected URL). Reject unsigned requests.
2. **Load** chunk and campaign. Always include `campaign_id` and `chunk_id` in every log line.
3. **Gate on campaign state:**
   * `CANCELLED` → mark chunk `CANCELLED`, return 200.
   * `PAUSED` or `PAUSED_ERROR` → mark chunk `HELD`, return 200 (consumed, no retry storm; Resume re-publishes).
4. **Short-circuit:** chunk already `SENT` → return 200.
5. **Claim with a lease:**
   `UPDATE dispatch_chunks SET status='SENDING', lease_until=now()+interval '120 seconds', attempt_count=attempt_count+1 WHERE id=$1 AND (status IN ('QUEUED','RETRY') OR (status='SENDING' AND lease_until < now())) RETURNING *`
   Zero rows means another invocation holds the chunk: return `503` with `Retry-After`; the retry will find it `SENT` and exit.
6. **Freeze the send set (first claim only):** select the chunk's `PENDING` recipients that are **not in `suppression_list`** *right now*; persist the resulting recipient IDs as `send_set`. Suppressed recipients become `SUPPRESSED`. Later attempts **reuse the stored `send_set`** so the payload never changes between attempts.
7. **Render:** for each recipient, Handlebars interpolation over precompiled template HTML, subject line, plaintext fallback, signed `unsubscribe_url`, and `List-Unsubscribe` headers. Tag each email with `campaign_id` and `recipient_id`.
8. **Send:** one `POST /emails/batch` with `Idempotency-Key: ecx/{campaignId}/chunk-{chunkId}` (stable across attempts and across epochs).
9. **Commit (single transaction):** recipients `SENT` with Resend message IDs (matched by order, with tags as a cross-check); chunk `SENT`; increment campaign counters.
10. **Error handling:**

| Condition | Action |
| :--- | :--- |
| Network error / timeout / Resend 5xx | Chunk `RETRY`; return 503 (QStash retries with backoff) |
| Resend 429 | Chunk `RETRY`; return 429 with `Retry-After` from Resend or a default |
| Resend 400/422 (batch validation is **atomic**: one bad address fails all 100) | **Bisect:** split the send set and re-send halves (derived idempotency keys) until the offending recipient is isolated; mark it `FAILED` with the provider error; send the rest. Cap extra calls per invocation; unresolved remainder is failed and a 489 is returned |
| Resend 401/403 (bad key, unverified domain) | Systemic: set campaign `PAUSED_ERROR`, mark chunk `HELD`, return 200. Do not burn retries on every chunk |
| Resend 409 (idempotency key reused with a different payload) | Should be impossible given the frozen send set; mark chunk `NEEDS_REVIEW`, return 489, alert |
| Unexpected handler exception | 500 (retryable) until retries are exhausted |

### 3.4 Duplicate-Prevention: Layered Guarantee

v1.1 claimed duplicates were "mathematically impossible." No queue delivering over HTTP can promise exactly-once delivery, so v2.0 states what is actually guaranteed and how:

| Layer | Protects against | Mechanism |
| :--- | :--- | :--- |
| 1. QStash deduplication | Double-publishing the same chunk (retried dispatch call, watchdog repair) | `Upstash-Deduplication-Id` per chunk and epoch |
| 2. Postgres claim + lease | Concurrent or repeated deliveries of the same message | Conditional `UPDATE ... RETURNING` on `dispatch_chunks`; `SENT` is terminal |
| 3. Resend `Idempotency-Key` | Lost response after Resend accepted the batch (the classic "sent but we never recorded it" case) | Stable key per chunk; Resend replays the original result instead of sending again |
| 4. Frozen `send_set` | Payload drift between attempts causing key conflicts | Recipients and rendering inputs fixed at first claim |

**Known residual risk:** Resend idempotency keys expire after 24 hours. A chunk that is still in an *ambiguous* state (attempted, outcome unknown) after 24 hours is moved to `NEEDS_REVIEW` and is **never auto-retried**; an operator reconciles it against Resend via the message tags before re-sending.

### 3.5 Pause, Resume, Cancel, and Recovery

* **Pause:** set campaign `PAUSED`. In-flight chunks finish; queued deliveries arrive, see the gate, mark themselves `HELD`, and return 200.
* **Resume:** set `SENDING` and `campaigns.epoch = epoch + 1`; re-publish all `HELD` chunks (and any `PLANNED` chunk a pause stopped before publishing) with the new epoch in the dedup ID (Resend key unchanged); re-arm the watchdog.
* **Cancel:** set `CANCELLED` and record `cancelled_by`; recipients still `PENDING` become `CANCELLED`; unstarted chunks (and `SENDING` chunks with an expired lease) become `CANCELLED`; best-effort cancel of queued QStash messages using the stored message IDs. The database gate is authoritative even if cancellation of a queued message fails.
* **Global kill switch (admin):** pause the `resend-global` flow-control key to hold all delivery across campaigns without discarding messages; resume to continue.
* **Watchdog repairs:** chunks stuck in `PLANNED` (publish failed) are re-published; chunks in `SENDING` with an expired lease and no live delivery are re-published; chunks ambiguous for more than 24 hours go to `NEEDS_REVIEW`; when every chunk is terminal, the campaign becomes `COMPLETED` or `COMPLETED_WITH_ERRORS`.
* **Final failure:** after QStash exhausts retries, it calls `/internal/jobs/chunk-failed`. The handler marks the chunk `FAILED`, marks unsent recipients `FAILED` with the last error, and updates counters. A copy also remains in the QStash DLQ for a limited retention window, so **Postgres is the durable failure record**. The dashboard offers "Retry failed chunks" (`POST /campaigns/:id/retry-failed`): it republishes `FAILED` chunks under `epoch + 1` with their frozen `send_set` and the same Resend key, only if the chunk's first attempt was less than 23 hours ago (Resend keeps idempotency keys for 24 hours); older chunks are left for operator review.

### 3.6 Webhook Processing
Unchanged in purpose, with these refinements for serverless:
* Verify Svix headers on the raw body; reject invalid signatures.
* **Idempotent by `svix-id`** via a unique `webhook_events` table.
* Respond quickly (single indexed write); no heavy work inline.
* **Forward-only status transitions** by rank (`SENT` < `DELIVERED`; `BOUNCED` and `COMPLAINED` are terminal and win), so out-of-order events cannot regress state.
* Hard bounces and complaints insert into `suppression_list` with `ON CONFLICT DO NOTHING`.
* Event tags (`campaign_id`, `recipient_id`) allow mapping even if the batch response was lost.

---

## 4. Data Model Changes

| Table | Change |
| :--- | :--- |
| `campaigns` | Status enum: `DRAFT`, `SENDING`, `PAUSED`, `PAUSED_ERROR`, `COMPLETED`, `COMPLETED_WITH_ERRORS`, `CANCELLED`. Add `chunk_size`, `epoch`, `test_sent_at` |
| `campaign_recipients` | Status enum adds `SUPPRESSED`, `FAILED`, `CANCELLED`. Index on `(campaign_id, status)` |
| **`dispatch_chunks` (new)** | `id`, `campaign_id`, `chunk_index`, `recipient_ids` (1 to 100, enforced by a check), `send_set`, `status` (`PLANNED`, `QUEUED`, `SENDING`, `RETRY`, `HELD`, `SENT`, `FAILED`, `CANCELLED`, `NEEDS_REVIEW`), `epoch`, `attempt_count`, `lease_until`, `qstash_message_id`, `idempotency_key`, `recipient_count`, `last_error`, `last_provider_status`, `attempt_log`, `first_attempt_at`, `provider_response`, `sent_at`, timestamps. Unique `(campaign_id, chunk_index)`; index `(campaign_id, status)`; partial index on `lease_until` where `status = 'SENDING'` |
| **`webhook_events` (new)** | `svix_id` (PK), `type`, `received_at` |
| `suppression_list` | Soft removal: add `created_by`, `removed_at`, `removed_by`. Uniqueness is a partial unique index on lower-cased email `WHERE removed_at IS NULL`, so a removed address can be suppressed again |
| `templates` | Add `compiled_html` (MJML compiled once at save/publish time) |

Campaign counters are updated atomically in the chunk commit transaction (`sent_count = sent_count + n`) and reconciled by the watchdog with a grouped count.

---

## 5. Frontend & UI Requirements (shadcn/ui)

The frontend application lives in `apps/web`, styled with **shadcn/ui** and **Tailwind CSS**. Component inventory, Flow 1 (New Campaign & Ingestion), Flow 2 (Template Selection & Preview) and Flow 3 (Test Send & Pre-Flight) are **unchanged from v1.1**. Changes:

1. **Flow 4: Live Campaign Monitor (revised)**
   * Telemetry uses **polling** (for example TanStack Query, 3-second interval, stopping on terminal states) rather than WebSockets or SSE, because serverless hosts are a poor fit for long-lived connections. Expected update latency is a few seconds.
   * Metric cards: Total Recipients, Delivered (green), Bounced/Suppressed (red/yellow), Progress bar. **New:** "Needs attention" card (failed recipients, `FAILED` and `NEEDS_REVIEW` chunks) with a **Retry failed chunks** action.
   * Controls: Pause, Resume, Cancel. Pause shows "Finishing in-flight batch…" until in-flight chunks complete.
2. **Dispatch confirmation dialog:** shows recipient count, number of chunks, and estimated completion time.
3. **Badges added:** `HELD`, `PAUSED_ERROR`, `NEEDS_REVIEW`, `COMPLETED_WITH_ERRORS`, `SUPPRESSED`.
4. **Upload limit:** serverless platforms cap request body size (typically a few MB). Cap uploads at **4 MB** for MVP (comfortably covers 10,000+ row CSVs; XLSX may be larger per row). Larger files are a stretch item using direct-to-object-storage upload (Section 11).
5. **Dispatch incomplete state:** a "Retry dispatch" action when publishing failed part-way (Section 3.2, step 4).

---

## 6. Detailed Team Workstream Allocations

```mermaid
graph TD
    subgraph Frontend ["Kenzy (Frontend Dashboard, from Dec 2026)"]
        UI1[shadcn/ui Init & Theme]
        UI2[Upload & Ingestion UI]
        UI3[Live Template Preview]
        UI4[Polled Telemetry & Controls]
    end

    subgraph Lead ["Divine Valentine Owai (Project Lead & Distributed Systems)"]
        D1[Monorepo, Serverless Hosting & Environments]
        D2[QStash Publisher + Flow Control]
        D3[send-chunk Handler + Resend Batch Adapter]
        D4[Retries, Failure Callback, Watchdog]
    end

    subgraph Data ["Mary Adelaja (Backend Data & Ingestion Lead)"]
        M1[Pooled Postgres Schema incl. dispatch_chunks]
        M2[CSV/XLSX Streaming Parser]
        M3[Sanitization & Normalizer]
        M4[Dedup + Suppression Guard incl. send-time recheck]
    end

    subgraph API ["Ismail Olaiwon (Tooling & API Specialist)"]
        I1[Campaign CRUD & Status]
        I2[Dispatch, Pause, Resume, Cancel]
        I3[Test Dispatch Endpoint]
        I4[Webhooks, Svix Verify, Idempotent Events]
    end

    subgraph Templates ["Divine Valentine Owai (Dynamic Templating, from Eyitayo, Dec 2026)"]
        B1[Handlebars Engine + MJML Precompile]
        B2[Master ECX Layout]
        B3[Template Catalog]
        B4[Batch Render Function + Fallbacks]
    end

    UI1 --> UI2
    UI2 -.-> I1
    M1 -.-> I1
    D2 -.-> I2
    B4 -.-> D3
    M1 -.-> D3
```

### 6.1 Divine Valentine Owai — Project Lead & Distributed Systems
**Accountability:** system reliability, queue throughput, provider-limit adherence, environments and deployment, engineering coordination.

1. **Monorepo, hosting, environments:** `apps/api` and `apps/web`, shared TypeScript config, environment separation (local, preview, production) with separate QStash tokens and signing keys per environment. Docker Compose is **local-development only** (Postgres plus the QStash local dev server); nothing containerized is operated in production.
2. **QStash publisher:** batch publish of chunk messages with dedup ID, flow-control key and value, retries, retry delay, timeout and failure callback; persistence of QStash message IDs.
3. **`send-chunk` handler:** the contract in Section 3.3 (verify, gate, claim lease, freeze send set, render, send, commit, error table).
4. **Resend batch adapter:** wrap the official Resend SDK with batch send, idempotency key support, bisect-on-validation-failure, and a **mock mode** for local and CI.
5. **Failure callback and watchdog:** `chunk-failed` handler; self-rescheduling watchdog; hourly safety-net schedule; `NEEDS_REVIEW` escalation; global kill switch via flow-control pause.
6. **Phase 1 spike** (Section 8.1) with a go/no-go decision.

### 6.2 Mary Adelaja — Backend Data & Ingestion Lead
**Accountability:** schema, upload streaming, sanitization, dedup, suppression.

1. **Schema (Drizzle):** all changes in Section 4, including `dispatch_chunks`, `webhook_events`, indexes, and pooled-connection-safe configuration (HTTP or pooled driver; no per-request long-lived connections).
2. **Streaming parser:** `.csv` and `.xlsx` via streaming readers; 4 MB upload cap; memory-safe on serverless. Legacy `.xls` is out of scope for MVP (the only maintained npm option, `xlsx@0.18.5`, has known vulnerabilities and we parse untrusted uploads); add it later if users need it, with a patched parser.
3. **Sanitization and validation:** lowercase/trim, strict address validation. **Validation must be strict enough to prevent Resend's atomic batch failure** (a malformed address would otherwise fail 100 emails).
4. **Dedup and suppression:** intra-file dedup at upload; suppression check at upload **and** at send time (Section 3.3, step 6).
5. **Ingestion audit response object** for the shadcn/ui dialog (unchanged).
6. **Chunk planner:** the transactional planning query in Section 3.2, step 2.

### 6.3 Ismail Olaiwon — Tooling & API Specialist
**Accountability:** REST lifecycle, control plane, webhooks.

1. **Campaign and recipient APIs:** unchanged from v1.1.
2. **Control endpoints:**
   * `POST /api/v1/campaigns/:id/dispatch` — validate, plan chunks, publish; returns **202** with chunk count.
   * `POST /api/v1/campaigns/:id/test-send` — single test email through Resend.
   * `POST /api/v1/campaigns/:id/pause` / `resume` / `cancel` — state transitions per Section 3.5.
   * `POST /api/v1/campaigns/:id/retry-failed` — re-publish failed chunks.
3. **Internal job routes:** route wiring and signature-verification middleware for `/internal/jobs/*`, excluded from bearer auth, covered by tests that unsigned requests are rejected.
4. **Webhook receiver:** Svix verification, `webhook_events` idempotency, forward-only transitions, auto-suppression (Section 3.6).
5. **Suppression APIs:** `GET`, `POST`, `DELETE /api/v1/suppression`; plus public one-click unsubscribe endpoint with signed tokens.

### 6.4 Divine Valentine Owai — Dynamic Email Templating
**Ownership:** taken over from Eyitayo Obembe on 2 December 2026. Items 1 to 5 were delivered by Eyitayo in PR #8; Divine owns them from here, plus item 6.

**Accountability:** template engine, layouts, catalog, per-chunk render performance.

1. **Handlebars engine** with strict XSS escaping and helpers (`formatDate`, `capitalize`, `ifEquals`, `default`).
2. **MJML precompile:** MJML compiles **once when a template is saved or published** and is stored as `compiled_html`. The send path runs only Handlebars interpolation, which keeps cold starts and per-chunk time low.
3. **Master layout** with logo header and compliant footer including `{{unsubscribe_url}}`; also provide `List-Unsubscribe` and `List-Unsubscribe-Post` header values for one-click unsubscribe.
4. **Template catalog:** `application-receipt`, `interview-invitation`, `admission-offer`, `rejection-encouragement`, `general-announcement`.
5. **Plaintext fallback generator** and **batch render function** `renderChunk(template, recipients[]) → Resend payload[]` (pure, deterministic, unit-tested for 100-recipient chunks).
6. **Template Preview API** for the live preview frame (unchanged).

### 6.5 Kenzy — Frontend Dashboard
**Ownership:** Kenzy joined on 2 December 2026 as frontend owner (previously Adekanye Olumide & Team).

Deliver Section 5: polling telemetry, new badges and "Needs attention" card, dispatch dialog with chunk/ETA, retry actions, 4 MB upload cap messaging.

### 6.6 Eyitayo Obembe — Product Owner
**Accountability:** product direction, prioritisation, and sprint acceptance. From 2 December 2026 Eyitayo no longer builds day to day.

1. **Product decisions** on scope and behaviour questions raised during a sprint.
2. **Sprint acceptance**, starting with the first end-to-end send.
3. **DNS authentication on GO54** (SPF, DKIM, DMARC), the production release gate. Start early: propagation and verification take days.

---

## 7. Environments, Hosting & Configuration

### 7.1 Footprint (no servers owned)
| Component | Type | Notes |
| :--- | :--- | :--- |
| `apps/web` | Static / CDN hosting | |
| `apps/api` | Serverless functions | Public and internal routes in one deployable |
| PostgreSQL | Managed, pooled (serverless Postgres) | Use the provider's pooler or HTTP driver |
| Queue | Upstash QStash | |
| Rate-limit store | Upstash Redis (managed, HTTP) | Shared counters for login and dispatch throttling. Required in production; an in-memory fallback exists for local development only |
| ESP | Resend | Plan quotas apply (Section 10) |
| DNS | GO54 | SPF, DKIM, DMARC gate unchanged |

**Hosting recommendation:** a single platform that deploys both `apps/web` and `apps/api` with public HTTPS URLs (for example Vercel, which QStash's own docs and SDKs target, or an equivalent such as Cloudflare or Render). This is a recommendation, not a requirement. Selection criteria: public HTTPS endpoints, function duration comfortably above the handler's p99, sufficient request-body size, and first-class environment variables and preview deployments.

### 7.2 Configuration
| Variable | Purpose |
| :--- | :--- |
| `QSTASH_TOKEN` | Publish and management API |
| `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Verify signed deliveries (supports key rotation) |
| `QSTASH_URL` | Override for the local dev server |
| `APP_BASE_URL` | Public HTTPS base URL QStash calls back to. Required in production, must be `https://` and not localhost, no trailing slash. The publisher and the signature verifier must both build URLs from this value. Replaces `INTERNAL_API_BASE_URL` |
| `WEB_ORIGINS` | Comma-separated browser origins allowed by CORS (default `http://localhost:5173`) |
| `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` | Sending (scoped to sending only) and Svix verification. The webhook secret is base64, optionally prefixed `whsec_` |
| `DATABASE_URL` | Pooled connection string. Use the pooler host and the privileged application role; never expose it to the browser |
| `JWT_SECRET`, `JWT_TTL` (`8h`) | Signs dashboard bearer tokens (`JWT_SECRET` minimum 32 characters). Per-user revocation is `users.token_version` |
| `UNSUBSCRIBE_TOKEN_SECRET` | Signs one-click unsubscribe links (minimum 32 characters). These tokens never expire; rotating this secret is the only way to invalidate links already mailed |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Shared store for API rate limiting. Required in production; optional locally (in-memory fallback) |
| `CHUNK_SIZE` (100), `FLOW_KEY` (`resend-global`), `FLOW_RATE` (2), `FLOW_PERIOD` (`1s`), `FLOW_PARALLELISM` (3) | Throughput controls |
| `QSTASH_RETRIES`, `QSTASH_RETRY_DELAY`, `QSTASH_TIMEOUT` | Retry policy |

### 7.3 Local development and preview environments
* Local: run the QStash local development server so that publishes are delivered to `localhost` without a public tunnel; Resend runs in **mock mode**.
* Preview deployments: QStash must be able to reach them. Hosts that put preview URLs behind authentication need a bypass for QStash or previews must not be used for dispatch testing.

---

## 8. Milestone & Phased Implementation Plan

Phase durations are unchanged from v1.1. The timeline has been reset to start today (13 November 2026). The QStash spike runs inside Phase 1, and the BullMQ tasks are replaced by their QStash equivalents of the same size.

```mermaid
gantt
    title ECX Batch Email Service Implementation Roadmap (v2.0)
    dateFormat  YYYY-MM-DD
    section Phase 1: Foundation & Scaffold
    Monorepo and serverless hosting and shadcn/ui init (Divine & Tayo)  :p1_1, 2026-11-13, 2d
    Pooled Postgres Drizzle schema incl dispatch_chunks (Mary)          :p1_2, 2026-11-13, 2d
    Handlebars engine and MJML precompile and Master layout (Eyitayo)  :p1_3, 2026-11-13, 2d
    QStash and Resend batch spike with go or no-go (Divine)             :p1_4, 2026-11-13, 2d
    section Phase 2: Core Pipeline & UI
    CSV/XLSX streaming parser and validator (Mary)                      :p2_1, after p1_2, 3d
    QStash publisher and send-chunk handler and Resend batch adapter (Divine) :p2_2, after p1_4, 3d
    Campaign CRUD and Dispatch endpoints (Ismail)                       :p2_3, after p1_2, 3d
    Core template catalog and renderChunk (Eyitayo)                    :p2_4, after p1_3, 3d
    shadcn/ui Campaign and Uploader screens (Web team)                  :p2_5, after p1_1, 3d
    section Phase 3: Deliverability, Webhooks & Telemetry
    Webhook receiver and Svix verify and idempotent events (Ismail)     :p3_1, after p2_3, 3d
    Auto-suppression engine and send-time recheck (Mary)                :p3_2, after p2_1, 2d
    Pause and Resume and Cancel and failure callback and watchdog (Divine) :p3_3, after p2_2, 3d
    Polled progress telemetry dashboard (Web team)                      :p3_4, after p2_5, 2d
    section Phase 4: Verification & Pilot
    Single-recipient test send verification (All)                       :p4_1, after p3_1, 2d
    Fault-injection suite (All)                                         :p4_2, after p4_1, 2d
    500-recipient simulated load test (All)                             :p4_3, after p4_2, 2d
    DNS authentication SPF/DKIM/DMARC on GO54 (Tayo)                    :p4_4, after p4_3, 2d
```

### 8.1 Phase 1 Spike: Verify Before Building
Two days, owned by Divine, with a written go/no-go. Items to confirm:

1. Signed publish → handler round trip on the chosen host, including signature verification on the raw body.
2. Flow control behaves as configured (`rate=2,period=1s,parallelism=3`) when 20+ chunks are published at once.
3. **Resend batch behavior:** 100 personalized emails per request; tags accepted per email; response IDs returned in input order; idempotency-key replay returns the original result; changed payload with the same key returns 409.
4. Bisect-on-validation-failure works within the handler's time budget.
5. `Retry-After` on 429 is honored by QStash; HTTP 489 stops retries; the failure callback fires after the final retry; DLQ entry appears.
6. Cancel-by-message-ID works for queued messages.
7. Local dev server round trip; preview-deployment reachability.
8. Cold-start plus pooled-DB latency for a 100-recipient chunk (p95 target under 15 s).

**Contingency:** if item 3 fails (for example, batch idempotency is not honored), fall back to **one recipient per message** using the single-send endpoint with per-recipient idempotency keys. Flow-control logic is unchanged, but throughput becomes request-bound (about 8.3 minutes per 1,000 emails at 2 requests/second), so a higher Resend rate limit would be required to meet the 5-minute target.

### 8.2 Fault-Injection Suite (Phase 4)
* Kill the handler after Resend returns 200 but before the DB commit → no duplicate on retry.
* Deliver the same chunk twice, sequentially and concurrently → one send.
* Resend 429 storm; Resend 5xx burst; Resend 401 mid-campaign (auto-pause).
* One malformed address inside a 100-recipient chunk → 99 sent, 1 failed with a clear error.
* Pause mid-campaign and resume; cancel mid-campaign.
* Publish failure after chunk planning → dispatch retry recovers.
* Duplicate and out-of-order webhooks.
* Recipient suppressed after upload but before send → not emailed.

---

## 9. Security, Deliverability & Governance

1. **Credential Secrecy:** QStash token and signing keys, Resend key, webhook secret, and DB credentials live in the host's secret store and are never committed. Separate QStash credentials per environment; use a sending-only Resend key.
2. **Internal route protection:** `/internal/jobs/*` is internet-reachable by design. Access control is **signature verification only** (current and next signing keys, raw body, URL match). Unsigned or invalid requests are rejected and logged. Signing keys are rotated on a schedule.
3. **Data minimization:** queue messages carry IDs only; recipient data and rendered content never transit QStash. QStash console logs and DLQ entries therefore contain no personal data.
4. **DNS Authentication Release Gate:** unchanged. SPF, DKIM, and DMARC on GO54 before production broadcasts.
5. **Data Privacy & Authorization:** bearer authentication on all `/api/v1` routes except the webhook receiver (Svix-signed) and the public unsubscribe endpoint (signed token). Unsubscribe is instant and frictionless. Bearer tokens are signed JWTs carrying only the user ID and `token_version`; the role and track scope are read from the `users` row on every request, so a role change, deactivation or `token_version` increment takes effect immediately. Authorization rules live in one permissions matrix: only ADMIN may remove suppression rows or use admin controls, CHAIRPERSON acts across tracks, and TRACK_LEAD only on assigned tracks. Track-scoped routes must supply a track resolver, or the route fails at startup.
6. **Audit trail:** QStash logs have short retention, so Postgres holds the durable per-chunk and per-recipient history.
7. **Rate limiting:** the login endpoint is limited per email and IP (10 per 10 minutes) and per email alone (30 per hour); dispatch is limited per user (5 per minute). Counters live in Upstash Redis so that limits hold across serverless instances. Login limiters **fail closed** if the store is unreachable (brute-force protection is not silently dropped); the dispatch limiter **fails open**, because the real guard against a double dispatch is the `DRAFT` state precondition and a Redis outage must not block a broadcast. The per-email login bucket counts failed attempts only: a successful login refunds its unit, so the owner signing in never spends it. Once failures fill it, the owner is refused too until the window slides, because the limit is checked before the password (otherwise the response would reveal a correct guess).
8. **Database access:** row-level security is enabled on every table with no policies, so the provider's Data API (anon and authenticated keys) returns nothing. Only the API's privileged connection reads and writes. Prefer removing `public` from the provider's exposed schemas, because the dashboard never uses the Data API. Enable RLS in a migration so every environment matches.
9. **Suppression soft removal:** suppression rows are never hard-deleted. Webhook inserts use `ON CONFLICT (email) WHERE removed_at IS NULL DO NOTHING`, and every upload-time and send-time check filters `removed_at IS NULL`.

---

## 10. Tradeoffs of the QStash Architecture

Pricing and limits below were reviewed on upstash.com on November 12, 2026. They change; re-verify before launch.

### 10.1 What we gain and what we give up

| Gain | Give up / Cost |
| :--- | :--- |
| **No servers, no Redis, no Docker in production.** No patching, no instance sizing, no worker-crash on-call | **More third-party dependencies.** Availability now depends on the host, the Postgres provider, Upstash, and Resend, instead of our own VM plus Resend |
| **Pay-per-use cost.** Retries are not billed; a 10,000-recipient campaign is roughly 100 chunk messages. Free tier allows 1,000 messages/day; pay-as-you-go is $1 per 100K messages | **Real ceiling moves to Resend's plan quotas** (daily and monthly send limits), which must be confirmed before the pilot. QStash is not the constraint |
| **Fewer moving parts to build:** retries, backoff, DLQ, dedup, scheduling, signed delivery, and rate limiting are provided | **Less control than BullMQ:** no in-process queue inspection or Bull-Board-style UI; per-key flow control is simpler than BullMQ's group limiters; ordering and fairness between concurrent campaigns sharing one key are not under our control |
| **Batching (100 per request)** reduces API calls about 100x and makes the 1,000-in-5-minutes target comfortable at the default 2 req/s | **Atomic batch validation:** one bad address fails the whole request, so we need strict pre-validation plus bisect logic |
| **Scales to zero and up automatically** during a broadcast | **Cold starts and function limits:** handler duration, request-body size (upload cap), and DB connection pooling must be designed for |
| **Built-in pause primitive for emergencies** (pause the flow-control key) | **Pause is cooperative:** up to the in-flight chunks (up to 100 emails each) still complete after Pause is pressed |
| **Source of truth in Postgres** simplifies reasoning and recovery | **More DB work per chunk** (claim, freeze, commit) and a stricter schema discipline |
| **Optional future send-later** via delayed delivery | **No exactly-once claim:** replaced by a layered at-least-once-plus-idempotency guarantee with a documented 24-hour ambiguity edge case (`NEEDS_REVIEW`) |

### 10.2 Risks and mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| QStash outage | Cannot dispatch during outage | Chunks stay in Postgres as `PLANNED`/`QUEUED`; watchdog and "Retry dispatch" re-publish after recovery (dedup IDs make it safe). Uptime SLA is only offered on Upstash's paid Prod Pack (listed at +$200/month); decide whether ECX needs it |
| Public internal endpoints | Forged job requests | Mandatory signature verification, tests for rejection, key rotation, IDs-only payloads |
| Shared Resend account | 429s from other apps consuming the same rate budget | Set `FLOW_RATE` below the account limit; confirm whether the key is dedicated to ECX |
| Lost HTTP response after Resend accepted batch | Duplicate on retry | Resend `Idempotency-Key`, frozen `send_set`, tag-based reconciliation |
| Free-plan retry cap | QStash's free plan defaults to 3 retries (paid plans 5) | v1.1's `attempts: 4` equals 1 try + 3 retries, so it fits; confirm limits during the spike |
| Debugging across several dashboards | Slower incident response | Correlation IDs (`campaign_id`, `chunk_id`) in every log line; per-chunk history in Postgres; runbook |
| Team ramp-up | Divine's workstream is rewritten; others touch the internal routes | Spike with a go/no-go; keep the provider and transport adapters behind interfaces |
| Local dev and preview friction | Slower iteration | QStash local dev server; mock Resend mode; documented preview-protection bypass |
| Rate-limit store (Upstash Redis) outage | Login returns an error; dispatch limiting is skipped | Login fails closed by design and recovers when the store returns; dispatch fails open and is still guarded by the `DRAFT` precondition |

### 10.3 Alternatives considered

| Option | Why not chosen (or when to prefer it) |
| :--- | :--- |
| **A. Keep BullMQ, host the worker on a managed container platform** (Render/Fly/Railway) plus managed Redis | Removes EC2 but still runs an always-on worker and Redis. Prefer if you need BullMQ's richer controls (per-group limiters, inspection UI) or per-recipient job granularity |
| **B. QStash publishes directly to Resend** (`Upstash-Forward-*` for the auth header; no handler of ours) | Least code, but emails must be rendered up-front inside the dispatch request, there is no send-time suppression recheck, no per-chunk state claim, and one message per recipient is request-bound at 2/s. Reasonable for tiny transactional sends, not for broadcast |
| **C. Upstash Workflow** (durable multi-step functions on top of QStash) | Elegant for orchestration, but adds a second abstraction and per-step messages, and makes pause/resume semantics less transparent. Revisit if the pipeline grows more steps |
| **D. AWS-native serverless** (SQS + Lambda, optionally SES) | Removes EC2 without leaving AWS; SQS and Lambda are mature, with native batching, visibility timeouts and DLQs. More IAM and infrastructure setup, and per-second rate limiting needs extra design. Prefer if the organization wants everything inside AWS or already operates it |

### 10.4 Recommendation
Proceed with QStash **conditional on the Phase 1 spike** (Section 8.1), because it removes every always-on component for a workload that is bursty and infrequent (a handful of campaigns per expo cycle), and Postgres already holds all state that matters. Choose Alternative A or D instead if the team prefers fewer external vendors, needs stronger SLA guarantees without paying for them, or the spike shows Resend's batch idempotency or QStash flow control does not behave as documented.

---

## 11. Open Questions & Stretch Items

1. **Host selection:** Vercel (recommended), Cloudflare, or Render? Who owns the account?
2. **Postgres provider** and plan; confirm pooled-connection and region (latency from Lagos).
3. **Resend plan and limits:** confirm daily and monthly quotas and the account rate limit; is the key shared with other ECX apps?
4. **Largest expected list:** if over about 20,000 recipients or files above 4 MB, add direct-to-object-storage upload and asynchronous ingestion (itself a QStash job).
5. **SLA expectation:** is community-grade availability acceptable, or is the paid Prod Pack needed?
6. **Send-later (scheduled broadcasts):** deferred; enabled by QStash delayed delivery if wanted.
7. **EC2 scope:** confirm EC2 was only running the worker/Redis stack (assumption in Section 0).

---

## 12. Sign-off & Document Approval

v1.1 approvals applied to the BullMQ architecture. Because the queue, compute, and failure semantics have changed, v2.0 requires fresh review.

| Role | Name | Status |
| :--- | :--- | :--- |
| **Development Team Lead (Product Owner)** | Eyitayo Obembe | **Re-approval Required** |
| **Distributed Systems & Email Lead (Project Lead)** | Divine Valentine Owai | **Pending Review** |
| **Backend Data & Ingestion Lead** | Mary Adelaja | **Pending Review** |
| **Tooling & API Specialist** | Ismail Olaiwon | **Pending Review** |
| **Dynamic Email Templating (from 2 December 2026)** | Divine Valentine Owai | **Pending Review** |
| **Frontend (from 2 December 2026)** | Kenzy | **Pending Review** |
