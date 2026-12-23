# ECX 7.0 Batch Email Service — Production Database Schema (10 Tables)

**Document Type:** Production Database Schema Specification  
**Derived From:** `ECX-Batch-Email-PRD-v2.md` (v2.0, Serverless Queue Architecture, Upstash QStash + Resend + Managed Pooled PostgreSQL via Drizzle ORM)  
**Author / Data Lead:** Mary Adelaja  
**Design Principle:** *QStash is the courier and the clock. Postgres is the source of truth.*  
Every table below exists so that any component (handler, queue, provider) can crash or redeliver and the system can recover from the database alone, with zero duplicate emails.

---

## Conventions & Standards

- **Primary Keys:** All primary keys are UUIDs (`uuid`, generated via `gen_random_uuid()`).
- **Timestamps:** All timestamp columns are `timestamptz` stored strictly in UTC. Applications display in `Africa/Lagos` (WAT, UTC+1).
- **Email Normalization:** Destination and sender email addresses are always stored lower-cased and trimmed.
- **Connection Model:** Handlers run in serverless functions; connections must use pooled PostgreSQL or HTTP drivers. Handlers open short transactions only (`claim`, `freeze send_set`, `commit`) and never hold transactions open across external HTTP calls.

---

## 1. Table Overview (10 Tables)

This is the consolidated 10-table design. Eight tables from an earlier 18-table draft were folded into these 10 tables to optimize for serverless execution without losing essential production capabilities (detailed in Section 4).

| Table | Purpose | Source |
| :--- | :--- | :--- |
| **`users`** | Dashboard users, roles, and track scope | [Added] PRD requires bearer auth + roles |
| **`tracks`** | Expo tracks and their branding | [Added] PRD: multi-track spreadsheets, track-branded templates |
| **`templates`** | Email template catalog (identity, slug, description, and content) | PRD s4 (extended) |
| **`template_versions`** | Immutable compiled template versions and merge variable schemas | [Added] Required for frozen-render guarantee (s3.3 steps 6–7) |
| **`campaigns`** | Campaign configuration, sender overrides, lifecycle status, counters, test-send and actor tracking | PRD s4 (extended) |
| **`uploads`** | Spreadsheet upload records and ingestion summaries (incl. row issues) | [Added] PRD s6.2.5 ingestion audit response |
| **`campaign_recipients`**| Individual recipients and their sending statuses | PRD s4 |
| **`dispatch_chunks`** | Chunk membership, sending state, leases, idempotency, attempt history | PRD s4 (extended) |
| **`suppression_list`** | Recipients who must not receive emails | PRD s4 (extended) |
| **`webhook_events`** | Resend delivery events and webhook deduplication | PRD s4 (extended) |

> **Deliberately Not Stored as Tables:**
> - **Unsubscribe tokens:** The PRD specifies HMAC-signed tokens; they are stateless. A recorded unsubscribe becomes a row in `suppression_list` with reason `UNSUBSCRIBE`.
> - **QStash messages:** Nothing in the queue is unrecoverable from PostgreSQL.

---

## 2. Enumerated Types (Enums)

| Enum | Allowed Values | Architectural Rationale |
| :--- | :--- | :--- |
| **`user_role`** | `ADMIN`, `CHAIRPERSON`, `TRACK_LEAD` | Authorization: only `ADMIN` may remove suppression rows and use admin controls; `CHAIRPERSON` sends across tracks; `TRACK_LEAD` only sends for assigned tracks. |
| **`campaign_status`** | `DRAFT`, `SENDING`, `PAUSED`, `PAUSED_ERROR`, `COMPLETED`, `COMPLETED_WITH_ERRORS`, `CANCELLED` | The state gate every handler checks (PRD s3.3 step 3). `PAUSED_ERROR` represents system-triggered pauses (e.g., Resend 401/403 or domain/sender errors). |
| **`recipient_status`** | `PENDING`, `SENT`, `DELIVERED`, `BOUNCED`, `COMPLAINED`, `SUPPRESSED`, `FAILED`, `CANCELLED` | Forward-only ranking: `SENT` < `DELIVERED`; `BOUNCED` and `COMPLAINED` are terminal and win (PRD s3.6). |
| **`chunk_status`** | `PLANNED`, `QUEUED`, `SENDING`, `RETRY`, `HELD`, `SENT`, `FAILED`, `CANCELLED`, `NEEDS_REVIEW` | Exactly the PRD s4 list. `SENT` is terminal; `NEEDS_REVIEW` is never auto-retried. |
| **`template_status`** | `DRAFT`, `PUBLISHED`, `ARCHIVED` | Only `PUBLISHED` templates can be chosen for an active broadcast campaign. |
| **`upload_status`** | `PROCESSING`, `COMPLETED`, `FAILED` | Enables the UI to show streaming ingestion progress and failure states. |
| **`suppression_reason`**| `HARD_BOUNCE`, `COMPLAINT`, `UNSUBSCRIBE`, `MANUAL` | Explains why an address is blocked; governs whether an admin may lift the suppression. |

---

## 3. Table Definitions

### 3.1 `users`
*Source: [Added] PRD s9.5 requires bearer auth on all `/api/v1` routes; the PRD distinguishes chairpersons and track leads.*  
The people who operate the dashboard. Every campaign, upload, and suppression action points to a user for audit attribution. Also carries track scope and token revocation versioning.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Stable identity referenced by campaigns, uploads, and suppression rows; avoids mutable email keys. |
| `email` | `text` | `NOT NULL`, `UNIQUE INDEX users_email_lower_unique ON lower(email)` | Login identity and contact; case-insensitive uniqueness prevents duplicate accounts. |
| `full_name` | `text` | `NOT NULL` | Shown in campaign lists and in 'launched by / paused by' UI headers. |
| `role` | `user_role` | `NOT NULL` | Authorization level. |
| `track_ids` | `uuid[]` | `NOT NULL DEFAULT '{}'` | Tracks a `TRACK_LEAD` may send for. Empty on `CHAIRPERSON`/`ADMIN` means all tracks. |
| `password_hash` | `text` | `NULL` | Argon2/bcrypt hash if ECX manages local credentials. `NULL` if external SSO is used. |
| `external_auth_id` | `text` | `NULL`, `UNIQUE` | Links to external IdP/SSO subject if used instead of local passwords. |
| `token_version` | `integer` | `NOT NULL DEFAULT 0` | Signed bearer tokens carry this integer. Incrementing it revokes all active sessions instantly. |
| `is_active` | `boolean` | `NOT NULL DEFAULT true` | ECX teams change yearly. Deactivation preserves history; deleting would orphan campaigns. |
| `last_login_at` | `timestamptz` | `NULL` | Allows administrators to audit stale accounts. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Standard audit metadata. |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Standard audit metadata. |

---

### 3.2 `tracks`
*Source: [Added] PRD s1.2 'multi-track spreadsheets' and 'track-branded HTML templates'.*  
The expo tracks. A spreadsheet row carries a track value; templates and email branding resolve from it.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Stable reference for templates and user scope. |
| `name` | `text` | `NOT NULL`, `UNIQUE` | Human-readable track name shown in dashboard UI. |
| `slug` | `text` | `NOT NULL`, `UNIQUE` | Machine key matched against the spreadsheet's track column during ingestion. |
| `brand_primary_color`| `text` | `NOT NULL`, `CHECK (brand_primary_color ~ '^#[0-9A-Fa-f]{6}$')` | Injected into the master MJML layout so each track's email is visibly on-brand; validated as a 6-digit hex color. |
| `logo_url` | `text` | `NULL` | Logo header for layout; must be an absolute HTTPS URL. |
| `default_reply_to` | `text` | `NULL` | Replies route to the specific track lead rather than a generic no-reply address. |
| `is_active` | `boolean` | `NOT NULL DEFAULT true` | Allows retiring tracks without breaking historical campaign logs. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Standard audit metadata. |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Standard audit metadata. |

---

### 3.3 `templates`
*Source: [PRD s4, extended]*  
Catalog entries such as `application-receipt`, `interview-invitation`, `admission-offer`, `rejection-encouragement`, `general-announcement`, plus user-created templates.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Reference for versions. |
| `track_id` | `uuid` | `FK tracks.id ON DELETE SET NULL`, `NULL` | `NULL` = generic/master template; set = track-specific branding. |
| `slug` | `text` | `NULL`, `UNIQUE` | Stable catalog key used by the seed script (upsert target) and template lookup; `NULL` for custom/user-created templates. |
| `name` | `text` | `NOT NULL` | Display name in the template picker dialog. |
| `description` | `text` | `NULL` | Helps chairpersons choose the correct template in the picker. |
| `subject` | `text` | `NOT NULL` | Default subject line for the template. |
| `mjml_content` | `text` | `NOT NULL` | Default MJML source content for the template. |
| `status` | `template_status` | `NOT NULL DEFAULT 'DRAFT'` | Prevents unfinished or retired templates from being used in broadcasts. |
| `created_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | Accountability for template creation and edits. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Standard audit metadata. |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Standard audit metadata. |

**Deferred columns (documented, not yet in `schema.ts`):**

| Field | Type | Constraints | Why it is necessary | Needed when |
| :--- | :--- | :--- | :--- | :--- |
| `current_version_id` | `uuid` | `FK template_versions.id`, `NULL`, `DEFERRABLE` | Pointer to the latest published version. | template publishing workflows pin an active pointer directly on the template row |

---

### 3.4 `template_versions`
*Source: [Added] Required by PRD s3.3 steps 6–7 and s3.4 layer 4 (frozen rendering inputs).*  
Immutable snapshots of a template. MJML is compiled once when a version is saved or published; the dispatch send path renders against `compiled_html`. Required merge variables are stored inside `variables_schema` (`{ "slug", "variables", "requiredVariables" }`).

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Referenced by `campaigns` row to freeze content. |
| `template_id` | `uuid` | `FK templates.id ON DELETE CASCADE`, `NOT NULL` | Parent template. |
| `version_number` | `integer` | `NOT NULL` | Human-readable version counter (`1`, `2`, ...). |
| `subject` | `text` | `NOT NULL` | Subject line snapshot for this template version. |
| `mjml_content` | `text` | `NOT NULL` | MJML source snapshot for this template version. |
| `compiled_html` | `text` | `NOT NULL` | Precompiled HTML (PRD s4) so chunks do not recompile MJML repeatedly. |
| `variables_schema` | `jsonb` | `NULL` | Stores template variable metadata (including `{ "slug", "variables", "requiredVariables" }` written by seed/template definitions). |
| `created_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | Accountability for template snapshots. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Snapshot creation timestamp. |

**Indexes & Constraints:**
- `UNIQUE (template_id, version_number)` (`template_versions_template_version_unique`): Prevents duplicate version numbers per template so `ORDER BY version_number DESC LIMIT 1` is deterministic.
- Rows are **immutable** after publish; updates require creating a new version.

**Deferred columns (documented, not yet in `schema.ts`):**

| Field | Type | Constraints | Why it is necessary | Needed when |
| :--- | :--- | :--- | :--- | :--- |
| `plaintext_template` | `text` | `NOT NULL` | Plaintext fallback for deliverability and accessibility. | separate plaintext rendering/storage is added to version snapshots |
| `content_hash` | `text` | `NOT NULL` | SHA-256 of the compiled output to verify sent content integrity. | cryptographic content-hash verification is wired into version creation and dispatch |

---

### 3.5 `campaigns`
*Source: PRD s4 (named explicitly). Adds `epoch`, `test_sent_at`, per-campaign sender fields, and `last_error`.*  
One broadcast campaign. This row is the state gate every `send-chunk` handler reads before sending (PRD s3.3 step 3). It records who triggered state changes, sender overrides (falling back to environment defaults during development), and which test send unlocked dispatch.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Correlation ID required on every log line; forms the Resend idempotency key. |
| `track_id` | `uuid` | `FK tracks.id ON DELETE SET NULL`, `NULL` | Optional track association for the campaign. |
| `name` | `text` | `NOT NULL` | Identifies the broadcast in the dashboard list. |
| `from_name` | `text` | `NULL` | Per-campaign sender display name; falls back to `DEFAULT_SENDER_NAME` when `NULL`. |
| `from_email` | `text` | `NULL`, `CHECK (from_email IS NULL OR from_email = lower(from_email))` | Per-campaign sender email; falls back to `DEFAULT_SENDER_EMAIL` when `NULL`. Domain allow-list (`ALLOWED_SENDER_DOMAINS`) is enforced in API logic. |
| `reply_to_email` | `text` | `NULL`, `CHECK (reply_to_email IS NULL OR reply_to_email = lower(reply_to_email))` | Per-campaign reply-to address; falls back to `tracks.default_reply_to` / defaults when `NULL`. |
| `template_version_id`| `uuid` | `FK template_versions.id ON DELETE RESTRICT`, `NOT NULL` | Pins the exact content to send (frozen rendering). |
| `status` | `campaign_status` | `NOT NULL DEFAULT 'DRAFT'` | Authoritative pause/resume/cancel gate. QStash cancellation is best-effort; this stops delivery. |
| `epoch` | `integer` | `NOT NULL DEFAULT 0` | Incremented on Resume/Retry-failed; part of QStash dedup IDs (`chunk_{id}_e{epoch}` and `watchdog_{campaignId}_e{epoch}`). |
| `total_recipients` | `integer` | `NOT NULL DEFAULT 0` | Denominator for progress bars and UI dispatch metrics. |
| `sent_count` | `integer` | `NOT NULL DEFAULT 0` | Atomically incremented in the chunk commit transaction (`sent_count = sent_count + n`). |
| `failed_count` | `integer` | `NOT NULL DEFAULT 0` | Feeds the "Needs attention" card. |
| `last_error` | `text` | `NULL` | Reason a campaign entered `PAUSED_ERROR` (e.g., `"Resend 403: domain not verified"`), shown on the monitor. Cleared on Resume. |
| `test_sent_at` | `timestamptz` | `NULL` | Pre-flight requirement: a successful test send must exist before dispatch. |
| `test_sent_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | Accountability for test-send execution. |
| `test_template_version_id`| `uuid` | `FK template_versions.id ON DELETE SET NULL`, `NULL` | Version tested; must equal `template_version_id` to prevent dispatch of untested edits. |
| `dispatched_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | User who clicked Launch. |
| `dispatched_at` | `timestamptz` | `NULL` | Mass dispatch start time; used for throughput measurement. |
| `paused_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | User who clicked Pause (`NULL` indicates automated system pause). |
| `cancelled_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | User who cancelled the campaign. |
| `created_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | Ownership and track-scope filtering. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Record creation timestamp. |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Last update timestamp. |

**Indexes & Constraints:**
- Partial index `campaigns_active_status_idx` on `(status) WHERE status IN ('SENDING', 'PAUSED', 'PAUSED_ERROR')` for watchdog safety-net scans.
- Index `campaigns_created_by_created_at_idx` on `(created_by, created_at DESC)` for dashboard campaign lists.
- Check constraints `campaigns_from_email_lower_check` and `campaigns_reply_to_email_lower_check` enforce lowercase normalization when non-null.
- Watchdog reconciles counters against `grouped COUNT(*)` over `campaign_recipients`.
- **Delivery counters are derived, not stored.** `delivered_count`, `bounced_count`, and `complained_count` are computed for telemetry with a grouped `COUNT(*)` over the `campaign_recipients (campaign_id, status)` index. Webhook-maintained columns would lock the campaign row after a recipient row, the opposite order to Cancel (campaign row, then recipients), and deadlock under load (DISPATCH_FLOW s8).

**Deferred columns (documented, not yet in `schema.ts`):** nothing in the API writes these today, so they are left out of the schema for now. Add them in a schema-only PR (via Mary) when the feature that needs them is built.

| Field | Type | Constraints | Why it is necessary | Needed when |
| :--- | :--- | :--- | :--- | :--- |
| `chunk_size` | `integer` | `NOT NULL DEFAULT 100`, `CHECK (chunk_size BETWEEN 1 AND 100)` | Configurable per-campaign chunk sizing up to Resend's batch limit of 100. | per-campaign chunk sizing is exposed in campaign configuration |
| `total_chunks` | `integer` | `NOT NULL DEFAULT 0` | Stored total chunk count for ETA/progress displays. | campaign rows persist precomputed chunk counts rather than deriving from `dispatch_chunks` |
| `cancelled_count` | `integer` | `NOT NULL DEFAULT 0` | Accounts for every recipient after Cancel so counters add up. | a campaign counter for cancelled recipients is wanted (today they can be counted from `campaign_recipients`) |
| `pause_reason` | `text` | `NULL` | Distinguishes user Pause from `PAUSED_ERROR` (e.g., 'Resend 401') so the UI instructs what to fix. | a separate `pause_reason` field is needed alongside `last_error` |
| `watchdog_message_id`| `text` | `NULL` | QStash message ID of the active self-rescheduling watchdog. | the watchdog should track or cancel its own pending message (today it dedups on `watchdog_{campaignId}_e{epoch}`) |
| `paused_at` | `timestamptz` | `NULL` | Drives the 'Finishing in-flight batch...' UI status. | the dashboard needs a pause timestamp (today in-flight chunks are counted from `lease_until`) |
| `cancelled_at` | `timestamptz` | `NULL` | Cancellation timestamp. | the dashboard needs a cancellation timestamp (today `updated_at` is the closest value) |
| `completed_at` | `timestamptz` | `NULL` | Timestamp when all chunks reached terminal states. | the watchdog marks a campaign `COMPLETED` or `COMPLETED_WITH_ERRORS` |

---

### 3.6 `uploads`
*Source: [Added] PRD s6.2.5 'Ingestion audit response object' for the shadcn/ui dialog.*  
One row per spreadsheet ingested into a campaign. Raw file bytes are streamed in-memory and never stored. This row preserves the ingestion audit summary and rejected row details.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Identifies the upload record. |
| `campaign_id` | `uuid` | `FK campaigns.id ON DELETE CASCADE`, `NOT NULL` | Owning campaign. |
| `filename` | `text` | `NOT NULL` | Source spreadsheet filename shown in upload history/audit UI. |
| `total_rows` | `integer` | `NOT NULL DEFAULT 0` | Total data rows read from the uploaded spreadsheet. |
| `valid_rows` | `integer` | `NOT NULL DEFAULT 0` | Rows ingested as valid campaign recipients. |
| `invalid_rows` | `integer` | `NOT NULL DEFAULT 0` | Rows rejected or flagged during ingestion. |
| `row_issues` | `jsonb` | `NULL` | Recorded row-level issues/errors encountered during ingestion. |
| `status` | `upload_status` | `NOT NULL DEFAULT 'PROCESSING'` | Drives UI upload progress and failure feedback (`PROCESSING`, `COMPLETED`, `FAILED`). |
| `uploaded_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | Accountability for recipient source data. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Ingestion start timestamp. |

**Deferred columns (documented, not yet in `schema.ts`):**

| Field | Type | Constraints | Why it is necessary | Needed when |
| :--- | :--- | :--- | :--- | :--- |
| `file_type` | `text` | `NOT NULL`, `CHECK (file_type IN ('csv', 'xlsx'))` | Persists normalized file format metadata on the upload row. | upload audit records store explicit format metadata |
| `file_size_bytes` | `integer` | `NOT NULL`, `CHECK (file_size_bytes <= 4194304)` | Persists byte size audit metadata on the upload row. | upload audit records store file size metadata |
| `file_sha256` | `text` | `NOT NULL` | Detects duplicate file uploads via content hash. | duplicate file-hash checks are persisted on `uploads` |
| `rows_duplicate` / `rows_suppressed` | `integer` | `NOT NULL DEFAULT 0` | Granular breakdown of duplicate vs suppressed rows. | upload summaries break out duplicate and suppressed counts separately |
| `row_issues_truncated` | `boolean` | `NOT NULL DEFAULT false` | Flags whether `row_issues` was capped at a maximum entry count. | issue list truncation is persisted as a boolean column |
| `column_mapping` | `jsonb` | `NULL` | Stores resolved spreadsheet column mappings. | custom column mapping config is persisted on `uploads` |
| `error_message` | `text` | `NULL` | Stores top-level failure error message for failed uploads. | failed uploads store a dedicated error message column |
| `completed_at` | `timestamptz` | `NULL` | Timestamp when ingestion finished. | upload completion timestamps are tracked separately from `created_at` |

---

### 3.7 `campaign_recipients`
*Source: PRD s4 (named explicitly). Status enum adds `SUPPRESSED`, `FAILED`, `CANCELLED`.*  
The per-recipient record: destination address, full recipient name, merge variables, delivery state, and provider message IDs.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Sent as Resend tag (`recipient_id`) so webhooks correlate even if batch responses are lost. |
| `campaign_id` | `uuid` | `FK campaigns.id ON DELETE CASCADE`, `NOT NULL` | Parent campaign. |
| `position` | `integer` | `NOT NULL` | Preserves source order; ensures deterministic chunk planning. |
| `email` | `text` | `NOT NULL`, `CHECK (email = lower(email))` | Lower-cased destination address for exact suppression matching. |
| `recipient_name` | `text` | `NOT NULL` | Full recipient name from source data; renderer derives `{{first_name}}` from its first word. |
| `merge_data` | `jsonb` | `NOT NULL` | Dynamic merge fields (interview time, score, track data, extra columns) for template rendering. |
| `status` | `recipient_status` | `NOT NULL DEFAULT 'PENDING'` | Forward-only lifecycle state. |
| `resend_message_id`| `text` | `NULL` | Message ID from Resend batch response; links webhooks to recipients. |
| `error_code` | `text` | `NULL` | Error code or failure detail recorded for `FAILED` or rejected recipients. |
| `attempt_count` | `integer` | `NOT NULL DEFAULT 0` | Number of send attempts made for this recipient. |
| `last_attempt_at` | `timestamptz` | `NULL` | Timestamp of the most recent send attempt. |
| `sent_at` | `timestamptz` | `NULL` | Provider acceptance timestamp. |
| `delivered_at` | `timestamptz` | `NULL` | Delivery webhook timestamp. |
| `bounced_at` | `timestamptz` | `NULL` | Bounce webhook timestamp. |
| `bounce_type` | `text` | `NULL` | Resend `bounce.type` (`'Permanent'`, `'Transient'`, `'Undetermined'`) or `'Suppressed'`; only `'Permanent'` auto-suppresses. |
| `complained_at` | `timestamptz` | `NULL` | Spam complaint webhook timestamp. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Creation timestamp. |

**Indexes & Constraints:**
- `UNIQUE (campaign_id, position)` (`campaign_recipients_campaign_position_unique`): Prevents concurrent uploads from assigning duplicate positions and preserves deterministic ordering.
- `UNIQUE (campaign_id, email)` (`campaign_recipients_campaign_email_unique`): Prevents duplicate recipient rows within a single campaign.
- `CHECK (email = lower(email))` (`campaign_recipients_email_lower_check`): Enforces lower-cased email storage.
- Index `campaign_recipients_campaign_status_idx` on `(campaign_id, status)` for chunk planning, counters, and "Needs attention" queries.
- Partial unique index `campaign_recipients_resend_message_id_unique` on `(resend_message_id) WHERE resend_message_id IS NOT NULL` for webhook lookup.

---

### 3.8 `dispatch_chunks`
*Source: PRD s4 (new in v2.0), extended with attempt history.*  
The unit of work: **1 QStash message = 1 chunk of up to 100 recipients = 1 Resend batch call**. Holds the lease, the frozen send set, recovery checkpoints, and durable attempt history.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Carried in QStash message body (payload hygiene: IDs only). |
| `campaign_id` | `uuid` | `FK campaigns.id ON DELETE CASCADE`, `NOT NULL` | Parent campaign and state gate lookup. |
| `chunk_index` | `integer` | `NOT NULL` | Sequential chunk index within the campaign; drives ETA and progress calculation. |
| `recipient_ids` | `uuid[]` | `NOT NULL`, `CHECK (cardinality(recipient_ids) BETWEEN 1 AND 100)` | Planned recipients for this chunk. |
| `send_set` | `uuid[]` | `NULL` | Recipients frozen at first claim after send-time suppression check. Reused on retries to prevent payload drift. |
| `status` | `chunk_status` | `NOT NULL DEFAULT 'PLANNED'` | Claim state machine. `SENT` is terminal; duplicates short-circuit immediately. |
| `epoch` | `integer` | `NOT NULL DEFAULT 0` | Increment on Resume; embedded in QStash dedup ID (`chunk_{id}_e{epoch}`). |
| `attempt_count` | `integer` | `NOT NULL DEFAULT 0` | Claim counter; enables retry thresholds and DLQ escalation. |
| `max_attempts` | `integer` | `NOT NULL DEFAULT 5` | Maximum allowed delivery attempts before escalating to failed/needs-review handling. |
| `next_attempt_at` | `timestamptz` | `NULL` | Scheduled earliest time for the next retry attempt. |
| `lease_until` | `timestamptz` | `NULL` | Lease expiration (`now() + 120s`). Prevents concurrent handler execution; allows recovery on crash. |
| `qstash_message_id`| `text` | `NULL` | Stored QStash message ID for cancellations and console tracing. |
| `idempotency_key` | `text` | `NOT NULL`, `UNIQUE` | `ecx/{campaignId}/chunk-{chunkId}`: Resend idempotency key, stable across all attempts and epochs. |
| `recipient_count`| `integer` | `NOT NULL` | Planned recipient count; speeds up dashboards without array unnesting. |
| `last_error` | `text` | `NULL` | Latest failure description displayed in the "Needs attention" card. |
| `last_provider_status`| `integer`| `NULL` | HTTP status returned by Resend (429, 5xx, 400, 401, 409). |
| `attempt_log` | `jsonb` | `NOT NULL DEFAULT '[]'` | Append-only log of the 10 most recent attempts: `{n, at, outcome, provider_status, returned_status, duration_ms, bisect_depth, error}`. |
| `first_attempt_at`| `timestamptz`| `NULL` | Start of ambiguity window. Chunks unresolved after 24h become `NEEDS_REVIEW` (PRD s3.4). |
| `provider_response`| `jsonb` | `NULL` | Raw Resend batch response (message IDs) for reconciliation if DB commit fails after send. |
| `sent_at` | `timestamptz` | `NULL` | Recorded at successful DB commit; used for throughput analytics. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Record creation timestamp. |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Last update timestamp. |

**Indexes & Constraints:**
- `UNIQUE (campaign_id, chunk_index)` (`dispatch_chunks_campaign_chunk_index_unique`): Guarantees that chunk planning is strictly idempotent.
- Index `dispatch_chunks_campaign_status_idx` on `(campaign_id, status)` for watchdog sweeps and dashboard polling.
- Partial index `dispatch_chunks_lease_until_idx` on `(lease_until) WHERE status = 'SENDING'` for efficient discovery of expired leases.
- Check constraint `dispatch_chunks_recipient_ids_len` (`cardinality(recipient_ids) BETWEEN 1 AND 100`).
- `attempt_log` is trimmed to the last 10 entries during `UPDATE` to maintain row size.

---

### 3.9 `suppression_list`
*Source: PRD s4 (named explicitly). Extended with soft-removal capabilities.*  
Global do-not-email list checked at upload and rechecked at send time (PRD s3.3 step 6). Protects sender reputation and honors opt-outs.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Stable reference for administrative actions. |
| `email` | `text` | `NOT NULL`, `CHECK (email = lower(email))` | Exact match against lower-cased recipient addresses. |
| `reason` | `suppression_reason`| `NOT NULL` | Identifies cause: hard bounce, complaint, unsubscribe, manual. |
| `bounce_subtype` | `text` | `NULL` | Provider diagnostic details. |
| `source_campaign_id`| `uuid` | `FK campaigns.id ON DELETE SET NULL`, `NULL` | Campaign that triggered the suppression. |
| `source_recipient_id`| `uuid` | `NULL` (no FK) | Recipient ID tag; retained even after old campaigns are purged. |
| `source_event_id` | `text` | `NULL` | Links to the specific webhook event that created the suppression. |
| `notes` | `text` | `NULL` | Administrator notes on manual additions. |
| `created_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | `NULL` for automated webhooks; set for manual admin additions. |
| `removed_at` | `timestamptz` | `NULL` | Soft removal timestamp instead of hard `DELETE`. Preserves audit evidence. |
| `removed_by` | `uuid` | `FK users.id ON DELETE SET NULL`, `NULL` | Admin user who lifted the suppression. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Timestamp when consent was withdrawn or bounce was recorded. |

**Indexes & Constraints:**
- Partial unique index `suppression_list_email_active_unique`: `UNIQUE (email) WHERE removed_at IS NULL`. Ensures one active suppression per address while allowing re-suppression if removed.
- Check constraint `suppression_list_email_lower_check`: `CHECK (email = lower(email))`.
- Send-time and upload-time suppression checks must **always filter `WHERE removed_at IS NULL`**.
- Rows are retained permanently even if old campaigns are archived.

---

### 3.10 `webhook_events`
*Source: PRD s4 (named explicitly).*  
Deduplication ledger that makes webhook processing idempotent by `event_id` (the Svix event ID), protecting against Resend/Svix duplicate and out-of-order deliveries.

| Field | Type | Constraints | Why it is necessary |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` | Surrogate primary key for the webhook event log row. |
| `event_id` | `text` | `NOT NULL`, `UNIQUE` | Svix event ID; duplicate deliveries use `ON CONFLICT DO NOTHING` for idempotency. |
| `event_type` | `text` | `NOT NULL` | Event type (`email.delivered`, `email.bounced`, `email.complained`, etc.). |
| `provider` | `text` | `NOT NULL DEFAULT 'resend'` | Event provider identifier. |
| `payload` | `jsonb` | `NOT NULL` | Raw event payload for diagnostic inspection and replay. |
| `resend_message_id`| `text` | `NULL` | Fallback mapping to `campaign_recipients.resend_message_id`. |
| `campaign_id` | `uuid` | `NULL` (no FK) | Extracted from Resend email tag; deliberately lacks FK so late webhooks succeed after purge. |
| `recipient_id` | `uuid` | `NULL` (no FK) | Extracted from Resend email tag; deliberately lacks FK so late webhooks succeed after purge. |
| `provider_event_at`| `timestamptz`| `NULL` | Provider's event timestamp; allows forward-only rules to ignore stale out-of-order webhooks. |
| `process_result` | `text` | `NULL`, `CHECK (process_result IN ('APPLIED', 'IGNORED_STALE', 'IGNORED', 'UNMAPPED', 'ERROR'))` | Audit trail for debugging and testing. `IGNORED` marks test sends and event types the service does not act on. |
| `processed` | `boolean` | `NOT NULL DEFAULT false` | Indicates whether the webhook event has completed processing. |
| `processed_at` | `timestamptz` | `NULL` | Timestamp when webhook processing finished. |
| `error_message` | `text` | `NULL` | Error message recorded when webhook processing fails. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Timestamp when webhook was recorded. |

**Indexes & Constraints:**
- Index `webhook_events_resend_message_id_idx` on `(resend_message_id)`.
- Index `webhook_events_campaign_created_idx` on `(campaign_id, created_at)`.
- Check constraint `webhook_events_process_result_check` enforcing valid `process_result` values.
- Handler write path executes in a single indexed transaction so the webhook endpoint returns promptly.

---

## 4. What Was Removed and Where It Went

Eight tables from an earlier 18-table draft were consolidated into the 10 tables above. The capabilities they provided are preserved as follows:

| Removed Table | Folded Into | Architectural Tradeoff |
| :--- | :--- | :--- |
| **`user_tracks`** | `users.track_ids (uuid[])` | Replaced join table with array. Track IDs are validated by API logic rather than DB foreign keys. |
| **`api_tokens`** | `users.token_version` + signed JWT/session | Replaced database-stored tokens with self-contained signed tokens. Incrementing `token_version` revokes all active tokens. No per-token naming. |
| **`sender_domains`** | Environment settings (`ALLOWED_SENDER_DOMAINS`, `DEFAULT_SENDER_EMAIL`, `DEFAULT_SENDER_NAME`) + `campaigns.from_email` / `from_name` / `reply_to_email` | Domain allow-list validation is enforced in API logic rather than an in-app database table. |
| **`upload_row_issues`**| `uploads.row_issues (jsonb)` + `uploads.invalid_rows` | Row issue details are stored in `uploads.row_issues` rather than a separate relational table. |
| **`chunk_attempts`** | `dispatch_chunks.attempt_log (jsonb, last 10)` + `last_provider_status` | Detailed SQL analysis across chunks is traded for a lightweight, self-contained attempt log on each chunk. |
| **`test_sends`** | `campaigns.test_sent_at`, `test_sent_by`, `test_template_version_id` | Only the latest successful test send is preserved on the campaign; previous failed test history is omitted. |
| **`audit_log`** | `campaigns.dispatched_by/paused_by/cancelled_by` + `suppression_list.created_by/removed_by` + structured app logs | Unified system-wide audit table replaced by direct actor foreign keys on target rows and structured JSON log lines containing `campaign_id` and `chunk_id`. |
| **`system_settings`** | QStash Flow-Control API + environment variables | Global pause is achieved by pausing QStash's `resend-global` key directly rather than storing a database flag. |

---

## 5. Relationships & Integrity Map

```mermaid
erDiagram
    users ||--o{ campaigns : "creates / dispatches / pauses / cancels"
    users ||--o{ uploads : "uploads"
    users ||--o{ templates : "authors"
    users ||--o{ template_versions : "versions"
    users ||--o{ suppression_list : "creates / removes"
    tracks ||--o{ templates : "brands"
    tracks ||--o{ campaigns : "scopes"
    templates ||--o{ template_versions : "snapshots"
    template_versions ||--o{ campaigns : "pins content"
    campaigns ||--o{ uploads : "ingests"
    campaigns ||--o{ campaign_recipients : "targets"
    campaigns ||--o{ dispatch_chunks : "plans into"
    campaigns ||--o{ suppression_list : "causes suppression (optional)"
```

---

## 6. Production & Operational Notes

1. **Connection Pooling & Driver Selection:**
   Must use a pooled PostgreSQL connection (e.g., Neon serverless driver, Supabase transaction pooler, or PgBouncer in transaction mode). Handlers must never open persistent transactions across external network calls.
2. **Atomic Transitions:**
   - Chunk Claim Lease: `UPDATE dispatch_chunks ... RETURNING *`
   - Chunk Commit: `campaign_recipients` status update + `dispatch_chunks` status `SENT` + `campaigns` counter increment in a single database transaction.
   - Chunk Planning: Insert `dispatch_chunks` rows + update campaign `SENDING` in a single transaction.
3. **Data Retention & Privacy:**
   `campaign_recipients`, `uploads.row_issues`, and `webhook_events.payload` contain personal data. Define a retention lifecycle (e.g. purge recipient personal data 90 days after expo cycle completion). Retain `suppression_list` permanently to prevent re-contacting opted-out individuals.
4. **Cascade Deletes:**
   Campaign deletion cascades to `uploads`, `campaign_recipients`, and `dispatch_chunks`. In contrast, `suppression_list` and `webhook_events` deliberately use `ON DELETE SET NULL` or no foreign keys so compliance records survive campaign deletions.
5. **Observability via Structured Logs:**
   Because unified audit and attempt tables were consolidated, every log line produced by `apps/api` must include `campaign_id` and `chunk_id` for complete log correlation.
6. **Row Level Security (RLS):**
   All tables enable Row Level Security (`ALTER TABLE "<table>" ENABLE ROW LEVEL SECURITY;`) with no public policies so Supabase Data API roles have no access while the API connects as table owner. Any new table must enable RLS in the migration that creates it.
