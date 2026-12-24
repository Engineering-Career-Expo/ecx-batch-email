# ECX 7.0 Batch Email Service — Dispatch Flow & Queue Architecture

**Document Type:** Architectural & Operational Specification  
**Derived From:** `ECX-Batch-Email-PRD-v2.md` (v2.0, Serverless Queue Architecture)  
**Authors:** Divine Valentine Owai (Project Lead), Mary Adelaja (Data Lead), Ismail Olaiwon (API Specialist)  
**Core Thesis:** *QStash is the courier and the clock. Postgres is the source of truth.*  
The system operates without any always-on background servers. QStash delivers scheduled and rate-throttled HTTPS push requests to stateless API endpoints, while PostgreSQL governs state, leases, idempotency, and recovery.

---

## 1. Architecture & Flow Overview

```mermaid
sequenceDiagram
    autonumber
    actor CP as Chairperson (Dashboard)
    participant API as Public API (/api/v1/*)
    participant DB as Pooled PostgreSQL
    participant QS as Upstash QStash
    participant H as Job Handler (/internal/jobs/*)
    participant RS as Resend Batch API
    participant WH as Webhook Receiver

    CP->>API: POST /campaigns/:id/dispatch
    API->>DB: 1. Validate preconditions & test-send
    API->>DB: 2. Transaction: Plan chunks (PLANNED) & set SENDING
    API->>QS: 3. Batch-publish chunk IDs + delayed Watchdog
    QS-->>API: Message IDs returned
    API->>DB: 4. Store qstash_message_id, mark QUEUED
    API-->>CP: 202 Accepted (chunk count, ETA)

    loop Each Chunk (Paced by QStash Flow Control)
        QS->>H: 5. Signed POST /internal/jobs/send-chunk
        H->>H: 6. Verify Upstash-Signature
        H->>DB: 7. Check campaign gate & claim lease (SENDING)
        H->>DB: 8. Freeze send_set (filter active suppressions)
        H->>H: 9. Render Handlebars over precompiled MJML
        H->>RS: 10. POST /emails/batch (Idempotency-Key)
        RS-->>H: 200 OK + Message IDs
        H->>DB: 11. Transaction: Recipients SENT, Chunk SENT, Counters +n
        H-->>QS: 200 OK (Job complete)
    end

    opt Delivery Events (Async)
        RS->>WH: POST /api/v1/webhooks/resend (Svix-signed)
        WH->>DB: Idempotent event write & forward-only update
    end
```

---

## 2. Detailed Dispatch Lifecycle

### Phase 1: Pre-Flight Verification & Release Gate
Before any broadcast is queued, the public endpoint `POST /api/v1/campaigns/:id/dispatch` enforces four strict preconditions:
1. **Campaign Status Gate:** Campaign must be in `DRAFT` status.
2. **Valid Recipient Threshold:** Must have at least one valid recipient in `campaign_recipients` with status `PENDING`.
3. **Verified Test-Send Lock:**
   - `campaigns.test_sent_at` must not be `NULL`.
   - `campaigns.test_template_version_id` must match `campaigns.template_version_id`. If a template is revised after testing, the lock resets and forces a new test send.
   - `POST /api/v1/campaigns/:id/test-send` sets all three of `test_sent_at`, `test_sent_by` and `test_template_version_id` once the email is accepted by Resend. It takes no recipient: the email always goes to the caller's own inbox, with a `[TEST]` subject prefix and an unsubscribe link signed for the caller, never for a real recipient.
4. **DNS Deliverability Release Gate:**
   - Production broadcasts under `@ecx.com.ng` must verify that SPF, DKIM, and DMARC (`v=DMARC1; p=none`) pass on GO54 (configured via `ALLOWED_SENDER_DOMAINS` and `DNS_RELEASE_GATE_PASSED`).

---

### Phase 2: Transactional Chunk Planning
Once preconditions pass, the dispatch process initiates a single database transaction:
1. **Recipient Selection:** All non-suppressed, `PENDING` recipients for the campaign are selected ordered deterministically by `position`:
   ```sql
   SELECT id FROM campaign_recipients 
   WHERE campaign_id = $1 AND status = 'PENDING'
   ORDER BY position ASC;
   ```
2. **Chunk Partitioning:** The recipient list is partitioned into chunks of up to 100 rows (`CHUNK_SIZE = 100`, matching Resend's batch endpoint maximum).
3. **Chunk Creation:** For each chunk, a row is inserted into `dispatch_chunks` with status `PLANNED` and a sequential index `chunk_index`:
   - `(campaign_id, chunk_index)` is unique, ensuring re-planning cannot duplicate chunks.
   - `idempotency_key` is calculated as `ecx/{campaignId}/chunk-{chunkId}`.
4. **Campaign State Lock:** The campaign status transitions from `DRAFT` to `SENDING`, setting `dispatched_at = now()` and `dispatched_by = user.id`.

---

### Phase 3: QStash Batch Publishing & Flow Control
Chunks are pushed into QStash using the QStash batch publish endpoint:
- **Destination:** `{APP_BASE_URL}/internal/jobs/send-chunk`
- **Payload Minimization (IDs Only):**
  ```json
  {
    "campaignId": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "chunkId": "4a123e45-6789-4bc3-a123-abcdef012345"
  }
  ```
  *Hygiene rule:* Recipient emails, names, and body text never transit QStash.

- **Required QStash Request Headers:**
  | Header | Value | Purpose |
  | :--- | :--- | :--- |
  | `Upstash-Deduplication-Id` | `chunk_{chunkId}_e{epoch}` | Prevents duplicate job creation if dispatch is retried or re-published |
  | `Upstash-Flow-Control-Key` | `resend-global` | Shared rate limiter across all active campaigns |
  | `Upstash-Flow-Control-Value` | `rate=2,period=1s,parallelism=3` | Honors Resend's 2 req/s limit with controlled concurrency |
  | `Upstash-Retries` | `3` | Number of automated delivery attempts on network or 5xx errors |
  | `Upstash-Retry-Delay` | `max(2000, pow(2, retried) * 2000)` | Exponential backoff delay |
  | `Upstash-Timeout` | `60s` | Maximum HTTP execution window for the handler |
  | `Upstash-Failure-Callback` | `{APP_BASE_URL}/internal/jobs/chunk-failed` | Endpoint called when all QStash retries are exhausted |

- **State Transition:** The returned QStash message ID is stored in `dispatch_chunks.qstash_message_id`, and chunk status transitions from `PLANNED` to `QUEUED`.
- **Watchdog Enrollment:** A delayed message targeting `{APP_BASE_URL}/internal/jobs/watchdog` is published to initiate campaign health monitoring.
- **Handling Partial Publish Failures:** If QStash publishing fails part-way, the endpoint returns an error. Unsent chunks remain `PLANNED`. The user can click "Retry dispatch"; re-publishing only selects `PLANNED` chunks, and deduplication IDs guarantee zero duplicate deliveries.
- **Failure Callback (`services/queue/chunk-failed.ts`):** QStash calls it after the last retry, and also after a 489. The original message arrives base64-encoded in `sourceBody`. The chunk is settled only when the callback's `sourceMessageId` equals the chunk's stored `qstash_message_id`, so a superseded message (the watchdog republished the chunk, or retry-failed re-planned it) can never fail a chunk that has a live one. A matching chunk in `QUEUED` or `RETRY`, or `SENDING` with an expired lease, becomes `FAILED`; its `PENDING` recipients become `FAILED` with `error_code = 'CHUNK_FAILED'` and `failed_count` moves with them, under the campaign row lock. Any other state (already settled by send-chunk, or inside a live lease) is acknowledged with 200 and left alone. The watchdog then completes the campaign as `COMPLETED_WITH_ERRORS`, and "Retry failed chunks" (§6.4) is the way back.

---

## 3. `send-chunk` Handler Execution Contract

The `/internal/jobs/send-chunk` handler is stateless, idempotent, and designed to survive cold starts, network dropouts, and duplicate invocations. Every invocation executes the following 10-step protocol:

```mermaid
flowchart TD
    Start([QStash Push Delivery]) --> Step1[1. Verify Upstash-Signature]
    Step1 -->|Invalid| Reject401[Reject HTTP 401]
    Step1 -->|Valid| Step2[2. Load Campaign & Chunk]
    Step2 --> Step3{3. Campaign Status Gate}
    Step3 -->|CANCELLED| MarkCancelled[Mark Chunk CANCELLED & Return 200]
    Step3 -->|PAUSED or PAUSED_ERROR| MarkHeld[Mark Chunk HELD & Return 200]
    Step3 -->|SENDING| Step4{4. Chunk Already SENT?}
    Step4 -->|Yes| ShortCircuit[Short-Circuit: Return 200 OK]
    Step4 -->|No| Step5[5. Atomic Lease Claim]
    Step5 -->|Lease Held by Other Handler| Return503[Return 503 Retry-After]
    Step5 -->|Lease Acquired| Step6[6. Freeze Send-Set & Suppression Check]
    Step6 --> Step7[7. Batch Render Handlebars Templates]
    Step7 --> Step8[8. Call Resend POST /emails/batch]
    Step8 --> ResultCheck{Provider Outcome?}
    ResultCheck -->|200 OK| Step9[9. Atomic Database Commit & Return 200]
    ResultCheck -->|429 Rate Limit| Handle429[Chunk RETRY -> Return 429 Retry-After]
    ResultCheck -->|5xx / Timeout| Handle5xx[Chunk RETRY -> Return 503]
    ResultCheck -->|400 / 422 Invalid Email| Bisect[Execute Bisection Algorithm]
    ResultCheck -->|401 / 403 Auth Failure| SystemicPause[Set PAUSED_ERROR, Chunk HELD, Return 200]
    ResultCheck -->|409 Key Conflict| Conflict[Chunk NEEDS_REVIEW -> Return 489]
```

### Detailed Execution Steps

#### 1. Signature Verification
Verify `Upstash-Signature` against raw request bytes using both `QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` (to support zero-downtime key rotation). Unsigned or invalid requests are rejected with HTTP 401.

#### 2. Context Loading & Structured Logging
Load `dispatch_chunks` and `campaigns` rows. All log statements must output structured JSON including `campaign_id` and `chunk_id`.

#### 3. Campaign State Gate
Check `campaigns.status`:
- `CANCELLED`: Update chunk status to `CANCELLED` and return HTTP 200 (stops retries).
- `PAUSED` or `PAUSED_ERROR`: Update chunk status to `HELD` and return HTTP 200. Returning 200 consumes the QStash message to prevent retry storms; when the campaign is resumed, the API re-publishes all `HELD` chunks under a new epoch.

#### 4. Short-Circuit
If `dispatch_chunks.status === 'SENT'`, the work is already done (a duplicate delivery occurred). Return HTTP 200 immediately.

#### 5. Atomic Lease Claim
Execute a conditional atomic update to claim exclusive execution rights for 120 seconds:
```sql
UPDATE dispatch_chunks
SET 
    status = 'SENDING',
    lease_until = now() + interval '120 seconds',
    attempt_count = attempt_count + 1,
    updated_at = now()
WHERE id = $1
  AND (
    status IN ('QUEUED', 'RETRY')
    OR (status = 'SENDING' AND lease_until < now())
  )
RETURNING *;
```
If zero rows are returned, another concurrent invocation currently holds the lease. Return HTTP 503 with a `Retry-After: 30` header. When QStash retries later, the chunk will either be `SENT` (short-circuit) or the lease will have expired.

#### 6. Freeze the Send-Set (Send-Time Suppression Recheck)
- **First Attempt (`send_set IS NULL`):** Query the chunk's planned recipients, cross-referencing against active rows in `suppression_list` (`WHERE removed_at IS NULL`). Any recipient found in the suppression list is immediately updated to `status = 'SUPPRESSED'`. The remaining valid recipient IDs are stored in `dispatch_chunks.send_set`.
- **Subsequent Retries:** Always reuse the stored `send_set`. This guarantees that the recipient list and rendered email payload **never change across retries**, strictly satisfying Resend's idempotency requirements.

#### 7. Dynamic Batch Rendering
Invoke the pure function `renderChunk(templateVersion, recipients)`:
- Handlebars interpolation over `template_versions.compiled_html`.
- Inject merge fields (`{{first_name}}`, `{{track}}`, etc.) and helper fallbacks.
- Generate RFC-compliant headers:
  - `List-Unsubscribe: <https://api.ecx.com.ng/api/v1/unsubscribe?token=...>`
  - `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
- Plaintext fallback generation for deliverability.
- Attach metadata tags to each email: `campaign_id` and `recipient_id`.

#### 8. Dispatch via Resend Batch API
Issue a single HTTP request:
- `POST https://api.resend.com/emails/batch`
- Header: `Idempotency-Key: ecx/{campaignId}/chunk-{chunkId}`
- Body: Array of up to 100 personalized email payloads.

#### 9. Atomic Database Commit
Upon receiving HTTP 200 from Resend:
```sql
BEGIN;
  -- 1. Mark chunk sent
  UPDATE dispatch_chunks 
  SET status = 'SENT', sent_at = now(), provider_response = $providerResponse
  WHERE id = $chunkId;

  -- 2. Mark recipients sent with provider message IDs
  UPDATE campaign_recipients 
  SET status = 'SENT', resend_message_id = $resendId, sent_at = now()
  WHERE id = $recipientId;

  -- 3. Atomically increment campaign counter
  UPDATE campaigns 
  SET sent_count = sent_count + $sentCount, updated_at = now()
  WHERE id = $campaignId;
COMMIT;
```
Return HTTP 200 OK to QStash to acknowledge delivery completion.

#### 10. Error Handling & Provider Status Mapping

| Condition / Status | Database Action | HTTP Response to QStash | Result |
| :--- | :--- | :--- | :--- |
| **Network Timeout / Resend 5xx** | `status = 'RETRY'`, record error in `attempt_log` | **HTTP 503** | QStash retries with exponential backoff. |
| **Resend 429 (Rate Limited)** | `status = 'RETRY'` | **HTTP 429** with `Retry-After` header | QStash respects header and pauses delivery. |
| **Resend 400 / 422 (Atomic Rejection)** | Execute Bisection Algorithm | **HTTP 200** (if resolved) or **HTTP 489** | Isolates bad recipient without failing good ones (see Section 5). |
| **Resend 401 / 403 (Invalid Key / Domain)** | Systemic: `campaign.status = 'PAUSED_ERROR'`, chunk `status = 'HELD'` | **HTTP 200** | Halts entire campaign cleanly; does not burn retries. |
| **Resend 409 (Idempotency Key Conflict)** | `status = 'NEEDS_REVIEW'`, alert operator | **HTTP 489** with `Upstash-NonRetryable-Error: true` | Halts automatic retries; requires operator investigation. |
| **Unhandled Exception** | Record error | **HTTP 500** | QStash retries until exhaustion, then triggers DLQ failure callback. |

---

## 4. Layered Idempotency Architecture

The system guarantees that recipients receive at most one email per campaign, even across server crashes, duplicate queue deliveries, or Resend API timeouts:

```
┌─────────────────────────────────────────────────────────────┐
│ Layer 1: QStash Deduplication ID                           │
│ Prevents duplicate messages from entering the queue         │
│ ID: chunk_{chunkId}_e{epoch}                                │
└──────────────────────────────┬──────────────────────────────┘
                               │ Passes once
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 2: PostgreSQL Lease & State Gate                      │
│ Prevents concurrent or duplicate executions of the handler   │
│ Condition: UPDATE ... WHERE status IN ('QUEUED','RETRY')    │
└──────────────────────────────┬──────────────────────────────┘
                               │ Claimed once
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 3: Frozen Send-Set (send_set)                         │
│ Prevents payload drift between retries                      │
│ send_set locked in Postgres at attempt 1                    │
└──────────────────────────────┬──────────────────────────────┘
                               │ Exact payload
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 4: Resend Idempotency-Key                             │
│ Protects against lost responses when Resend already sent    │
│ Key: ecx/{campaignId}/chunk-{chunkId}                       │
└─────────────────────────────────────────────────────────────┘
```

### The 24-Hour Ambiguity Window
Resend stores idempotency keys for 24 hours. If a chunk's execution status remains unresolved (e.g. handler crashed, network went down, database was unreachable) for more than 24 hours:
- The self-rescheduling watchdog moves the chunk to `NEEDS_REVIEW`.
- send-chunk's lease claim also refuses any chunk first attempted more than 23 hours ago, atomically with the claim, and moves it to `NEEDS_REVIEW` (answering 489). So a late QStash retry, a resume of an old `HELD` chunk, or a campaign whose watchdog chain died can never reach Resend after the key has expired. A chunk inside a live lease is left to its holder.
- The chunk is **never auto-retried**.
- An operator reconciles delivery status against Resend logs using the email tags (`campaign_id`, `chunk_id`) before taking manual action.

---

## 5. Bisection Algorithm for Atomic Batch Failures

### The Problem
Resend's batch endpoint is **atomic**: if 1 email address out of 100 is syntactically invalid or rejected by the provider, Resend returns HTTP 400 or 422 and **rejects all 100 emails**.

### The Solution: Sub-Batch Bisection
When a 400 or 422 error occurs on a chunk send, the handler executes an in-memory bisection routine:

```mermaid
flowchart TD
    Batch[100 Recipients Batch Rejection 400] --> Split[Split into Left: 50 & Right: 50]
    Split --> SendL[Send Left 50 with Key: .../chunk-id-L1]
    Split --> SendR[Send Right 50 with Key: .../chunk-id-R1]
    SendL -->|Success 200| LeftSent[50 Recipients Marked SENT]
    SendR -->|Fails 400| SplitR[Split into Right-A: 25 & Right-B: 25]
    SplitR --> Deep[Recurse until Base Case: Single Recipient]
    Deep --> BadFound[Single Bad Recipient Identified: Mark FAILED]
    Deep --> RemainderSent[Remaining 49 Recipients Marked SENT]
```

### Bisection Protocol
1. **Recursion Limit:** Maximum bisection depth is capped at 7 levels (sufficient to isolate single items from 100: $\log_2(100) \approx 6.64$).
2. **Derived Idempotency Keys:** Every sub-batch uses a deterministic child idempotency key:
   - Left sub-batch: `ecx/{campaignId}/chunk-{chunkId}-b1-L`
   - Right sub-batch: `ecx/{campaignId}/chunk-{chunkId}-b1-R`
3. **Outcome:**
   - Valid sub-batches are accepted and committed as `SENT`.
   - The offending recipient is isolated, marked `status = 'FAILED'`, and annotated with `failure_reason = 'Provider atomic validation rejection'`.
   - The overall chunk is marked `SENT` (completed with partial row failures), and the dashboard reflects the failed recipient in the "Needs attention" card.
   - If bisection depth or time budget is exceeded, the remaining unresolved items are marked `FAILED` and HTTP 489 (non-retryable) is returned.

---

## 6. Operational Controls & Lifecycle State Machine

### 6.1 Pause Campaign
1. User clicks **Pause** in the dashboard $\rightarrow$ `POST /api/v1/campaigns/:id/pause`.
2. Database sets `campaigns.status = 'PAUSED'` and `paused_by = user.id`.
3. In-flight chunks currently executing inside their 120-second lease finish sending.
4. Queued QStash messages arriving after the pause see the gate in Step 3 of the handler, update their status to `HELD`, and return HTTP 200 (consuming the message to prevent retry backoff accumulation).
5. The dashboard displays *"Finishing in-flight batch..."* while any chunk is `SENDING` with an unexpired `lease_until`.

### 6.2 Resume Campaign
1. User clicks **Resume** $\rightarrow$ `POST /api/v1/campaigns/:id/resume`.
2. In one transaction that first locks the campaign row, the database sets `campaigns.status = 'SENDING'` and `epoch = epoch + 1`, and clears `last_error`.
3. The API resets every `HELD` chunk, and any `PLANNED` chunk that a pause stopped before it was published, to `PLANNED` under the new epoch. `QUEUED` and `RETRY` chunks keep their live QStash messages, which now pass the gate.
4. Chunks are re-published to QStash, after the transaction commits, using the incremented epoch in the deduplication key:
   - `Upstash-Deduplication-Id: chunk_{chunkId}_e{newEpoch}`
   - *Note:* The Resend `Idempotency-Key` remains `ecx/{campaignId}/chunk-{chunkId}`, guaranteeing that even if a previously held chunk partially sent, Resend will not send duplicate emails.
5. Watchdog message is re-published.

### 6.3 Cancel Campaign
1. User clicks **Cancel** $\rightarrow$ `POST /api/v1/campaigns/:id/cancel`.
2. Database sets `campaigns.status = 'CANCELLED'` and `cancelled_by = user.id`.
3. Recipients still in `PENDING` transition to `CANCELLED`. Chunks in `PLANNED`, `QUEUED`, `RETRY` or `HELD`, and chunks in `SENDING` whose lease has expired, become `CANCELLED`. A chunk still inside its lease finishes, and its commit marks its recipients `SENT` by ID, even if cancel already set them to `CANCELLED`, because the email really went out.
4. The API issues best-effort cancellation calls to QStash using stored `qstash_message_id` values.
5. Even if QStash cancellation fails or messages are already in flight, the database state gate (`Step 3`) halts all queued executions.

### 6.4 Retry Failed Chunks
1. User clicks **Retry failed chunks** $\rightarrow$ `POST /api/v1/campaigns/:id/retry-failed`. The campaign must be `SENDING` or `COMPLETED_WITH_ERRORS`; a paused campaign must be resumed first, otherwise the republished chunks would only be marked `HELD`.
2. In one transaction that first locks the campaign row, only `FAILED` chunks whose `first_attempt_at` is less than 23 hours ago are selected. Resend keeps an idempotency key for 24 hours, and a failed chunk may already have partly sent, so older chunks are skipped and left for operator review. `NEEDS_REVIEW` chunks are never touched.
3. The database sets `epoch = epoch + 1`. Each selected chunk returns to `PLANNED` under the new epoch with `attempt_count`, `lease_until` and `qstash_message_id` cleared. `first_attempt_at` and `send_set` are kept, so the retry re-sends exactly the frozen payload under the same Resend key.
4. The chunk's `FAILED` recipients return to `PENDING`, `campaigns.failed_count` is reduced by the same number, and the campaign returns to `SENDING`.
5. After commit, the watchdog is re-armed and the `PLANNED` chunks are published.

### 6.5 Global Emergency Kill Switch
If Resend account limits are compromised or an organization-wide incident occurs:
1. Administrator pauses the QStash Flow-Control key `resend-global`:
   ```bash
   curl -X POST https://qstash.upstash.io/v2/flow-control/resend-global/pause \
        -H "Authorization: Bearer $QSTASH_TOKEN"
   ```
2. QStash immediately halts delivery across **all active campaigns** without discarding queued messages.
3. Resuming the flow control key continues delivery seamlessly.

The same operation from the repo, using the QStash credentials in `apps/api/.env`: `npm --prefix apps/api run queue:kill-switch -- pause|resume|status`. Campaign statuses do not change; chunks already inside send-chunk finish.

---

## 7. Self-Rescheduling Watchdog & Stuck-Chunk Recovery

To prevent abandoned jobs without running persistent cron daemons, the system uses a **self-rescheduling delayed QStash message**:

```mermaid
flowchart LR
    Dispatch[Dispatch Campaign] --> PubWD[Publish Watchdog with Delay: 60s]
    PubWD --> Wakeup[Watchdog Awakens: /internal/jobs/watchdog]
    Wakeup --> Scan[Scan dispatch_chunks for Campaign]
    Scan --> CheckStuck{Stuck Chunks?}
    CheckStuck -->|PLANNED & Unqueued| Repub1[Re-publish to QStash]
    CheckStuck -->|SENDING & Expired Lease| Repub2[Reset to RETRY & Re-publish]
    CheckStuck -->|Attempted > 24 Hours| Escalate[Mark NEEDS_REVIEW & Alert]
    CheckStuck --> Done[Check Campaign Terminal State]
    Done -->|Still SENDING| Resched[Re-publish Watchdog with Delay: 60s]
    Done -->|All Chunks Terminal| Stop([Campaign COMPLETED: Terminate Watchdog])
```

- **Zero Idle Cost:** The watchdog message only exists while a campaign is actively in `SENDING` status. Once all chunks reach terminal states (`SENT`, `FAILED`, `CANCELLED`, `NEEDS_REVIEW`), the watchdog stops re-scheduling itself.
- **Dedup and re-arming:** dispatch, resume and retry-failed arm run 0 with deduplication ID `watchdog_{campaignId}_e{epoch}`; each later run re-arms the next as `watchdog_{campaignId}_e{epoch}_r{run}` (body `{campaignId, epoch, run}`). QStash keeps a dedup ID for 10 minutes, so re-running a half-failed dispatch at the same epoch inside that window is dropped as a duplicate; that is why the watchdog re-publishes itself on every run while chunks are still in flight, and does not rely on dispatch to re-arm it. A run whose re-arm fails answers 503, so QStash retries the run (every step is idempotent). A run for an older epoch, or for a campaign no longer `SENDING`, stops the chain.
- **What one run does, in order** (`services/queue/watchdog.ts`):
  1. Chunks first attempted more than 23 hours ago (one hour inside Resend's 24-hour key, the same margin as §6.4) and not inside a live lease → `NEEDS_REVIEW`.
  2. `HELD` chunks in a `SENDING` campaign (a delivery that read `PAUSED` just before a resume committed) → `PLANNED` at the current epoch.
  3. `SENDING` chunks with an expired lease → `RETRY`, and `QUEUED` / `RETRY` chunks untouched for 15 minutes (message lost) are re-published with deduplication ID `chunk_{chunkId}_e{epoch}_a{attempt_count}`, so QStash does not drop them as the original.
  4. `PLANNED` chunks are published through the same path as dispatch.
  5. Under the campaign row lock, `sent_count` / `failed_count` are recomputed from recipient statuses; if no chunk is `PLANNED`, `QUEUED`, `SENDING`, `RETRY` or `HELD`, the campaign becomes `COMPLETED`, or `COMPLETED_WITH_ERRORS` when any chunk is `FAILED` / `NEEDS_REVIEW` or any recipient `FAILED`.
- **Safety Net Schedule:** A single QStash Schedule (`0 * * * *` UTC, schedule ID `ecx-watchdog-sweep`, created or updated by `npm --prefix apps/api run queue:schedules`) calls `/internal/jobs/watchdog-sweep` hourly to revive any campaign whose watchdog chain was lost (`services/queue/watchdog-sweep.ts`).
  - **Heartbeat:** every watchdog run first writes `{epoch, run, at}` to Upstash Redis under `ecx:wd:{campaignId}` (kept 48h). Best effort: a Redis failure never stops a run.
  - **Sweep rule:** for each `SENDING` campaign, a beat at the current epoch less than 5 minutes old means the chain is alive. Otherwise the sweep re-arms the run the chain would have armed next: `run + 1` for a stale beat, run 0 when there is no beat or it is from an older epoch. Because that is the same dedup ID the chain itself would publish, a chain that was only slow is collapsed by QStash rather than duplicated.
  - A failed re-arm answers 503 so QStash retries the sweep; campaigns already re-armed dedup on the retry. If Redis cannot be read, every chain is treated as lost.

---

## 8. Webhook Ingestion & Delivery Feedback Loop

Resend sends Svix-signed delivery webhooks to `POST /api/v1/webhooks/resend`. Implementation: `api/routes/v1/webhooks.ts`, `services/webhooks/{resend-event,state-machine,event-ledger}.ts`.

```mermaid
flowchart TD
    Webhook[Incoming Resend Webhook] --> Svix[Verify Svix signature on raw body]
    Svix -->|Invalid| Reject400[400: Svix does not redeliver]
    Svix -->|Valid| Tx[BEGIN]
    Tx --> Claim[INSERT webhook_events ON CONFLICT event_id DO NOTHING]
    Claim -->|Conflict| Dup[COMMIT, 200 DUPLICATE]
    Claim -->|Inserted| Parse{Envelope valid?}
    Parse -->|No| Err[Record ERROR]
    Parse -->|Yes| Map[Map recipient: tag pair, else email_id; lock row]
    Map --> Fwd{Status in the event's allowed-from set?}
    Fwd -->|Yes| Update[Update campaign_recipients]
    Fwd -->|No| Stale[Leave as is]
    Update --> Supp{Permanent bounce, complaint, or email.suppressed?}
    Stale --> Supp
    Supp -->|Yes| InsertSupp[INSERT suppression_list ON CONFLICT email WHERE removed_at IS NULL DO NOTHING]
    Supp -->|No| Record[Record process_result]
    InsertSupp --> Record
    Err --> Commit[COMMIT, 200]
    Record --> Commit
    Tx -.->|DB failure anywhere| Rollback[ROLLBACK incl. the claim, 500: Svix redelivers]
```

**One transaction.** The ledger claim, the recipient transition, the suppression insert and the recorded outcome commit together. If the ledger row were committed first and processing failed afterwards, the redelivery would be acknowledged as a duplicate and the event (perhaps a hard bounce) lost. Every genuine event gets a 2xx, including ones the service cannot use (recorded as `IGNORED`, `UNMAPPED` or `ERROR`): redelivering identical bytes cannot change the outcome. Only a database failure returns 5xx.

### Event effects

Order, not provider timestamps, decides: an event applies only if the recipient is in one of its source statuses, checked in a single conditional `UPDATE` on a locked row. `provider_event_at` is recorded for audit only; timestamps from different Resend systems can be skewed.

| Resend event | Recipient becomes | Only from | Suppression |
| :--- | :--- | :--- | :--- |
| `email.sent` | `SENT` | `PENDING`, `CANCELLED`, `SUPPRESSED` | none |
| `email.delivered` | `DELIVERED` | the above, `FAILED`, `SENT` | none |
| `email.bounced` | `BOUNCED` (`bounce_type` = `bounce.type`) | the above, `DELIVERED` | `HARD_BOUNCE` only if `bounce.type = Permanent` |
| `email.suppressed` | `BOUNCED` (`bounce_type` = `Suppressed`) | as bounced | `HARD_BOUNCE` |
| `email.complained` | `COMPLAINED` | as bounced | `COMPLAINT` |
| `email.failed` | `FAILED` (`error_code` = `PROVIDER_FAILED`) | `PENDING`, `SENT` | none |
| anything else, or tag `test=true` | unchanged (`IGNORED`) | | none |

`BOUNCED` and `COMPLAINED` are terminal. Provider evidence overrides statuses this service set itself (`CANCELLED`, `SUPPRESSED`, `FAILED`), because cancel lets in-flight chunks finish and a `FAILED` chunk may have been accepted; each override is logged at `warn`.

**Suppression follows the event, not the transition.** A complaint arriving after a bounce is stale as a transition but is still honoured.

**Mapping.** The `campaign_id` + `recipient_id` tag pair is authoritative when both are valid UUIDs, with no fallback, so a tag naming another campaign's recipient cannot touch it. Otherwise `data.email_id` is matched against `campaign_recipients.resend_message_id`. Tag values are validated before any query. An unmapped hard bounce or complaint suppresses the address from the payload only when it names exactly one: for a multi-recipient message Resend does not say which address bounced.

### Contract with the send-chunk commit

1. Every batch email carries the tags `campaign_id` and `recipient_id`.
2. The commit must be forward-only: `SET status = 'SENT' ... WHERE id = ANY(send_set) AND status IN ('PENDING', 'CANCELLED')`, and `resend_message_id = COALESCE(resend_message_id, $id)`. A `delivered` webhook can arrive before the commit transaction runs; an unconditional update would move that recipient back from `DELIVERED` to `SENT`.
3. The receiver never writes `campaigns`. `delivered`, `bounced` and `complained` counts are derived with a grouped `COUNT` over `campaign_recipients (campaign_id, status)`. Incrementing counters per event would lock the campaign row in the opposite order to Cancel (campaign row, then recipients) and deadlock under load.
