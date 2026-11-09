# ECX 7.0 Batch Email Service — Product Requirements Document (PRD)

**Version:** 1.0 — Initial Engineering Draft  
**Date:** November 9, 2026 (Africa/Lagos)  
**Product Owner:** Eyitayo Obembe, ECX 7.0 Development Team Lead  
**Project Lead:** Divine Valentine Owai, Distributed Systems & Email Lead  
**Engineers Assigned:** Mary Adelaja, Ismail Olaiwon, Chikairo Blessing  
**File Location:** `ECX-Batch-Email-PRD.md`  

---

## 1. Executive Summary & Context

### 1.1 Background & The "Why"
In previous editions of the Engineering Career Expo (ECX), mass communications (application receipts, interview invitations, onboarding notices, event broadcasts) were managed either manually or via brittle Gmail API schedulers. In the ECX 6.0 handover, outgoing Lead Teslim Sadiq identified this as the single largest operational friction point for the organization: chairpersons and track leads were forced to spend hours manually copying and sending individual emails or dealing with crashed mail merges that hit Google daily sending limits.

His explicit handover recommendation was:
> *"I believe you should jump on this. It makes the work of the chairpersons easy cos they don't have to manually send hundreds of mails. Should be your top priority project."*

### 1.2 Mission Statement
The **ECX Batch Email Service** is a decoupled, fault-tolerant, high-throughput email broadcast and transactional delivery system. It ingests multi-track spreadsheets, validates and deduplicates recipients, compiles dynamic track-branded HTML templates, and dispatches bulk emails through an asynchronous, rate-limited queueing pipeline with full delivery, bounce, and complaint tracking.

### 1.3 Key Architectural Decisions
1. **Email Service Provider (ESP):** **Resend API** is selected for initial development and MVP deployment. The provider abstraction layer will remain decoupled so that swapping to AWS SES in the future requires only updating the transport adapter.
2. **DNS & Deliverability Strategy:** Initial development and test dispatches will run using verified Resend sandbox/domain keys. Production-wide broadcasts under `@ecx.com.ng` will be unlocked once SPF, DKIM, and DMARC (`v=DMARC1; p=none`) DNS records are configured on GO54.
3. **Queue Architecture:** Redis + **BullMQ** running in a Node.js/TypeScript environment to guarantee atomic queue operations, strict rate-limiting, exponential backoff, worker concurrency isolation, and dead-letter queue (DLQ) containment.
4. **Data Persistence:** PostgreSQL with Drizzle ORM to maintain campaigns, recipient logs, delivery states, and suppression lists.

---

## 2. Goals & Success Metrics

### 2.1 Core Objectives
1. **Zero Google Account Penalties:** Completely eliminate reliance on personal/executive Gmail accounts for batch communications.
2. **Guaranteed Delivery & Non-Duplication:** Ensure that even if a server process restarts mid-dispatch, no recipient receives a duplicate email, and no unsent jobs are dropped.
3. **Provider Limit Adherence:** Automatically throttle outbound dispatch to strictly honor the configured Resend rate limits (e.g., 2–10 requests/second).
4. **Automated Hygiene (Suppression):** Automatically catch hard bounces and spam complaints via webhooks and record them into a persistent suppression table to protect domain sender reputation.
5. **Clear Operational Visibility:** Provide chairpersons and leads with real-time campaign statistics: total recipients, queued, sent, delivered, bounced, and failed counts.

### 2.2 Success Metrics
* **Throughput:** Capable of dispatching 1,000 personalized emails within 5 minutes without tripping provider 429 rate limit errors.
* **Idempotency Guarantee:** 100% duplicate prevention on retries and network errors.
* **Bounce Rate Target:** Below 2% bounce rate via strict upload pre-validation and automatic suppression.
* **Failure Recovery Time:** Zero manual database interventions required to recover from worker restarts.

---

## 3. System Architecture & High-Level Flow

```
[ Chairperson / Admin ]
          │
          │ 1. Upload XLSX/CSV + Select Template + Schedule
          ▼
   ┌──────────────────────────────────────────────────────────┐
   │                  REST API LAYER (Ismail)                 │
   │  • Campaign Management        • Dispatch & Pause Flow    │
   │  • Recipient Query APIs       • Webhook Receiver         │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 2. Ingestion & Validation
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │              DATA INGESTION PIPELINE (Mary)              │
   │  • Stream CSV/XLSX Parser     • Email Regex & Normalizer │
   │  • Deduplication Engine       • Suppression Check        │
   │  • PostgreSQL Batch Insert (Drizzle ORM)                 │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 3. Enqueue Jobs
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │            DISTRIBUTED QUEUE WORKER (Divine)             │
   │  • BullMQ Queue Pipeline      • Token-Bucket Throttling  │
   │  • Idempotent Job Keys        • Exponential Backoff      │
   │  • Dead-Letter Queue (DLQ)    • Graceful Shutdown        │
   └────────────┬─────────────────────────────▲───────────────┘
                │                             │
                │ 4. Fetch & Compile          │
                ▼                             │
   ┌───────────────────────────┐              │
   │   TEMPLATE ENGINE (Bless) │              │
   │  • Handlebars / MJML      │              │
   │  • Branded ECX Layouts    │              │
   │  • Variable Interpolation │              │
   │  • Plaintext Fallback     │              │
   └────────────┬──────────────┘              │
                │                             │
                │ 5. Rendered HTML + Text     │
                ▼                             │
   ┌──────────────────────────────────────────┴───────────────┐
   │                   RESEND API GATEWAY                     │
   │            (Transactional Email Provider)                │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 6. Outbound Dispatch
                            ▼
                   [ Recipient Inboxes ]
                            │
                            │ 7. Webhook Callbacks (Delivered, Bounced, Opened)
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │              WEBHOOK PROCESSING (Ismail)                 │
   │  • Svix Signature Verification                           │
   │  • Status Updates (SENT -> DELIVERED / BOUNCED)          │
   │  • Auto-Suppression Insertion (Mary's DB Schema)         │
   └──────────────────────────────────────────────────────────┘
```

---

## 4. Detailed Team Workstream Allocations

To eliminate ambiguity, each team member has an exhaustive, clearly defined domain of ownership, input dependencies, and concrete deliverables.

```mermaid
graph TD
    subgraph Lead ["Divine Valentine Owai (Project Lead & Distributed Systems)"]
        D1[Repo Scaffold & Architecture]
        D2[Redis & BullMQ Pipeline]
        D3[Resend Transport Adapter]
        D4[Rate Limiting & Concurrency]
        D5[DLQ & Worker Resilience]
    end

    subgraph Data ["Mary Adelaja (Backend Data & Ingestion Lead)"]
        M1[PostgreSQL Schema Design]
        M2[CSV/XLSX Streaming Parser]
        M3[Data Sanitization & Normalizer]
        M4[Deduplication & Suppression Guard]
        M5[Recipient DB Repositories]
    end

    subgraph API ["Ismail Olaiwon (Tooling & API Specialist)"]
        I1[Campaign Lifecycle Endpoints]
        I2[Dispatch, Pause & Cancel Controls]
        I3[Test Dispatch Endpoint]
        I4[Webhook Receiver & Svix Auth]
        I5[Suppression & Status APIs]
    end

    subgraph Templates ["Chikairo Blessing (Dynamic Templating Lead)"]
        B1[Handlebars/MJML Engine]
        B2[Responsive ECX Master Layout]
        B3[Pre-built Core Template Catalog]
        B4[Context Token Interpolation]
        B5[Preview & Plaintext Generator]
    end

    M1 -.-> I1
    M2 -.-> I1
    D2 -.-> I2
    B1 -.-> D2
    D3 -.-> I4
```

---

### 4.1 Divine Valentine Owai — Project Lead & Distributed Systems

**Role:** Distributed Systems Architect & Project Lead  
**Accountability:** System uptime, worker stability, queue throughput, provider rate limit adherence, and engineering coordination.

#### Detailed Responsibilities & Deliverables:
1. **Project Leadership & Engineering Standards:**
   * Initialize the project repository (`ecx-batch-email`), directory structure, linting (`eslint`), formatting (`prettier`), TypeScript configuration, and local Docker environment (`compose.yaml` with Redis and PostgreSQL).
   * Lead sprint check-ins, unblock teammates, review pull requests, and ensure seamless contract alignment between Mary's data models, Blessing's templates, and Ismail's endpoints.
2. **BullMQ Queue Engine Architecture:**
   * Design and instantiate the core BullMQ Queue: `email-dispatch-queue`.
   * Configure worker concurrency controls (configurable via environment variable, defaulting to 5 concurrent workers per instance).
   * Implement **Token-Bucket Throttling / Rate Limiting**: Configure BullMQ rate limiter (e.g. `limiter: { max: 10, duration: 1000 }` to enforce an absolute ceiling of 10 requests per second to Resend).
3. **Idempotency & Duplicate Prevention:**
   * Generate deterministic BullMQ `jobId`s formatted as:  
     `jobId = `campaign_${campaignId}_recipient_${recipientId}_attempt_${hash}`.
   * Guarantee that if a dispatch request is triggered twice or a worker crashes mid-execution, duplicate emails are mathematically impossible.
4. **Retry Strategies & Backoff:**
   * Configure worker retry strategies using exponential backoff:  
     `attempts: 4, backoff: { type: 'exponential', delay: 3000 }`.
   * Differentiate between retryable errors (network timeouts, DNS blips, provider 429/500/503 responses) and non-retryable errors (invalid email format, unverified domain 400s, account suspended 403s).
5. **Dead-Letter Queue (DLQ) & Failure Handling:**
   * Establish a dead-letter queue (`email-dispatch-dlq`) for jobs that exceed maximum retry attempts.
   * Persist stack traces and final error payloads back into the recipient database log through Mary's repository layer.
6. **Graceful Worker Shutdown:**
   * Listen to `SIGTERM` and `SIGINT` system signals. Ensure current in-flight network requests to Resend finish before terminating the worker process.
7. **Resend SDK Adapter:**
   * Wrap the official `@resend/node` client into a dedicated transport service.
   * Provide a mock transport adapter for automated testing and local development so developers do not burn Resend quota during development.

---

### 4.2 Mary Adelaja — Backend Data & Ingestion Lead

**Role:** Backend Data & Ingestion Lead  
**Accountability:** Database schema design, file upload streaming, data sanitization, deduplication, and suppression logic.

#### Detailed Responsibilities & Deliverables:
1. **Relational Database Modeling (PostgreSQL + Drizzle ORM):**
   * **`campaigns` Table:**
     * `id` (UUID, Primary Key)
     * `title` (VarChar) — e.g. "ECX 7.0 Development Track Acceptance"
     * `subject` (VarChar) — e.g. "Welcome to ECX 7.0: {{track}} Track!"
     * `sender_name` (VarChar) — e.g. "ECX Team"
     * `sender_email` (VarChar) — e.g. "noreply@ecx.com.ng"
     * `reply_to` (VarChar, Nullable)
     * `template_id` (UUID, Foreign Key to templates)
     * `status` (Enum: `DRAFT`, `VALIDATED`, `QUEUED`, `PROCESSING`, `COMPLETED`, `PAUSED`, `CANCELLED`, `FAILED`)
     * `total_recipients`, `sent_count`, `delivered_count`, `bounced_count`, `failed_count` (Integers)
     * `scheduled_at`, `created_at`, `updated_at` (Timestamps)
   * **`templates` Table:**
     * `id` (UUID, Primary Key)
     * `name` (VarChar, Unique) — e.g. `interview-invite`
     * `description` (Text)
     * `html_body` (Text)
     * `text_body` (Text, Fallback)
     * `required_variables` (JSONB Array) — e.g. `["name", "track", "interview_time", "meet_link"]`
     * `created_at`, `updated_at` (Timestamps)
   * **`campaign_recipients` Table:**
     * `id` (UUID, Primary Key)
     * `campaign_id` (UUID, Foreign Key to campaigns, Indexed)
     * `email` (VarChar, Indexed)
     * `name` (VarChar, Nullable)
     * `metadata` (JSONB) — stores arbitrary dynamic fields like track, phone, score, interview link
     * `status` (Enum: `PENDING`, `QUEUED`, `SENT`, `DELIVERED`, `BOUNCED`, `COMPLAINED`, `FAILED`, `SUPPRESSED`)
     * `provider_message_id` (VarChar, Indexed, Nullable) — Resend message ID
     * `error_message` (Text, Nullable)
     * `dispatched_at`, `delivered_at`, `updated_at` (Timestamps)
   * **`suppression_list` Table:**
     * `id` (UUID, Primary Key)
     * `email` (VarChar, Unique, Indexed)
     * `reason` (Enum: `HARD_BOUNCE`, `SPAM_COMPLAINT`, `MANUAL_UNSUBSCRIBE`)
     * `source_campaign_id` (UUID, Nullable)
     * `created_at` (Timestamp)
2. **Streaming File Upload & Parser Engine:**
   * Build multipart file upload ingestion supporting `.csv`, `.xlsx`, and `.xls`.
   * Implement streaming parsing using `csv-parser` and `exceljs`/`xlsx` streaming readers so that importing lists with 10,000+ rows consumes under 50MB of RAM.
3. **Data Sanitization & Validation Pipeline:**
   * Email sanitization: lowercase trimming, strict RFC 5322 regex validation, rejection of trailing whitespace or malformed syntax.
   * Full name formatting: title casing, removal of stray symbols.
   * Dynamic column mapping: automatically detect common headers (`Full Name`, `Candidate Name`, `Email Address`, `Track`, `Role`) and map all unmapped columns into the recipient's `metadata` JSONB object.
4. **Intelligent Deduplication & Suppression Filter:**
   * **Intra-file Deduplication:** Scan the uploaded list and identify duplicate email entries within the same file. Keep the first occurrence and record duplicate rows in the ingestion audit report.
   * **Suppression Cross-Reference:** Query the incoming emails against the `suppression_list` table. Any email found on the suppression list must be flagged as `SUPPRESSED` and automatically excluded from dispatch.
5. **Ingestion Audit Response Object:**
   * When ingestion finishes, return a comprehensive parsing report:
     ```json
     {
       "total_rows_parsed": 450,
       "valid_recipients": 442,
       "duplicates_skipped": 5,
       "suppressed_skipped": 2,
       "malformed_emails": [
         { "row": 12, "raw_value": "john@@gmail", "error": "Invalid email format" }
       ]
     }
     ```

---

### 4.3 Ismail Olaiwon — Tooling & API Specialist

**Role:** Tooling & API Specialist  
**Accountability:** REST API lifecycle, control-plane endpoints, test dispatches, secure webhook reception, signature verification, and delivery tracking.

#### Detailed Responsibilities & Deliverables:
1. **Campaign Management API (`/api/v1/campaigns`):**
   * `POST /api/v1/campaigns` — Create a new campaign (title, subject, sender identity, template ID).
   * `GET /api/v1/campaigns` — List all campaigns with pagination (`page`, `limit`), status filters (`status=COMPLETED`), and date ordering.
   * `GET /api/v1/campaigns/:id` — Get full campaign status details, including a real-time progress counter:
     ```json
     {
       "id": "uuid",
       "title": "ECX 7.0 Development Cohort Acceptance",
       "status": "PROCESSING",
       "counts": {
         "total": 500,
         "queued": 120,
         "sent": 380,
         "delivered": 365,
         "bounced": 2,
         "failed": 0
       },
       "started_at": "2026-11-10T10:00:00Z"
     }
     ```
   * `PATCH /api/v1/campaigns/:id` — Update draft campaign metadata.
   * `DELETE /api/v1/campaigns/:id` — Remove a draft campaign.
2. **Recipient Attachment & Audience APIs:**
   * `POST /api/v1/campaigns/:id/recipients/upload` — Multipart endpoint receiving Mary's CSV/XLSX parser stream and linking parsed records to the campaign.
   * `GET /api/v1/campaigns/:id/recipients` — Paginated view of recipients for a given campaign with search and filter by status (`?status=BOUNCED`).
3. **Dispatch & Execution Control Endpoints:**
   * `POST /api/v1/campaigns/:id/dispatch` — Core trigger: validates that the campaign has a template, has valid recipients, and is not already running; locks the campaign state to `QUEUED`, and hands off jobs to Divine's BullMQ queue.
   * `POST /api/v1/campaigns/:id/test-send` — Dispatch a single test email with sample dummy variables to an admin's inbox (e.g. `eyitayo@ecx.com.ng`) to visually confirm email rendering before committing the full blast.
   * `POST /api/v1/campaigns/:id/pause` — Pause the active BullMQ queue for this campaign.
   * `POST /api/v1/campaigns/:id/resume` — Resume a paused queue.
   * `POST /api/v1/campaigns/:id/cancel` — Drain remaining pending jobs from the queue and mark unsent recipients as `CANCELLED`.
4. **Resend Webhook Ingestion & Cryptographic Verification (`POST /api/v1/webhooks/resend`):**
   * Secure the webhook endpoint using **Svix signature verification** headers (`svix-id`, `svix-timestamp`, `svix-signature`) using the configured `RESEND_WEBHOOK_SECRET`. Reject any unverified or spoofed requests immediately with HTTP 401.
   * Implement idempotent webhook handling (store processed `svix-id` or event IDs to prevent duplicate status increments on network retries).
   * Process event types:
     * `email.sent` ➔ Update recipient status to `SENT`.
     * `email.delivered` ➔ Update recipient status to `DELIVERED`, increment campaign `delivered_count`, record `delivered_at`.
     * `email.bounced` ➔ Update status to `BOUNCED`, increment `bounced_count`, record bounce diagnostic code, and call Mary's suppression service to insert the address into `suppression_list`.
     * `email.complained` ➔ Mark as `COMPLAINED` and immediately add to `suppression_list`.
     * `email.opened` / `email.clicked` ➔ Record engagement metrics in recipient metadata.
5. **Suppression Management APIs (`/api/v1/suppression`):**
   * `GET /api/v1/suppression` — Paginated list of suppressed emails with reason and timestamp.
   * `POST /api/v1/suppression` — Manually add an email to the suppression list.
   * `DELETE /api/v1/suppression/:email` — Remove an email from the suppression list (with admin authorization check).
6. **API Security, Middleware & Observability:**
   * Internal Bearer API key authentication middleware (`X-ECX-API-KEY`) to protect all dispatch and administrative routes.
   * Zod validation schemas on all incoming request bodies and query parameters.
   * Health endpoints: `GET /health` (basic alive ping) and `GET /health/ready` (validates active connection to PostgreSQL and Redis).

---

### 4.4 Chikairo Blessing — Dynamic Email Templating Lead

**Role:** Dynamic Email Templating & Content Specialist  
**Accountability:** Template engine setup, mobile-responsive email layouts, dynamic variable interpolation, and production email template catalog.

#### Detailed Responsibilities & Deliverables:
1. **Handlebars / MJML Template Engine:**
   * Build the template rendering module using **Handlebars** (or compile from **MJML** to guarantee cross-client responsiveness across Apple Mail, Gmail, Outlook, and mobile apps).
   * Implement strict HTML escaping by default to prevent script injection / XSS from user-submitted spreadsheet fields.
   * Create custom template helpers:
     * `{{formatDate date "DD MMMM YYYY"}}`
     * `{{capitalize text}}`
     * `{{ifEquals a b}}`
     * `{{default value "Fallback"}}` (e.g. `Hi {{default name "Applicant"}}`).
2. **Master ECX 7.0 Layout (`layouts/main.hbs`):**
   * Construct an bulletproof, responsive master wrapper featuring:
     * High-res ECX 7.0 logo header (CDN-hosted).
     * Content body container with standard typography and button styles.
     * Universal compliance footer with:
       * Organization name & contact email (`ecxunilag@gmail.com` / `contact@ecx.com.ng`).
       * Reason for receiving the email ("You received this because you applied for the ECX 7.0 Development Track").
       * One-click unsubscribe link token `{{unsubscribe_url}}`.
3. **Core Pre-Built Template Catalog:**
   * **Template 1: `application-receipt`**
     * Confirms receipt of application submissions.
     * Dynamic tokens: `name`, `track`, `submission_timestamp`, `application_id`.
   * **Template 2: `interview-invitation`**
     * Invites shortlisted candidates for interviews.
     * Dynamic tokens: `name`, `track`, `date`, `time_wat`, `meet_link`, `interviewer_name`.
   * **Template 3: `admission-offer`**
     * Official congratulatory acceptance letter.
     * Dynamic tokens: `name`, `track`, `cohort_start_date`, `slack_invite_link`, `acceptance_deadline`.
   * **Template 4: `rejection-encouragement`**
     * Respectful notification with invitation to join general community webinars and discord/telegram channels.
     * Dynamic tokens: `name`, `track`, `community_link`.
   * **Template 5: `general-announcement`**
     * Chairperson announcement / general broadcast.
     * Dynamic tokens: `name`, `headline`, `body_content`, `cta_button_text`, `cta_button_url`.
4. **Plaintext Fallback Generator:**
   * Build automated converter (e.g. using `html-to-text`) to automatically generate clean, legible ASCII `text/plain` alternatives for every outgoing email so non-HTML readers and spam filters receive high deliverability scores.
5. **Template Preview & Validation Utility:**
   * Provide a CLI test script or preview endpoint:  
     `POST /api/v1/templates/:id/preview` passing sample JSON context to render and inspect the output HTML directly in a browser before approving for production.

---

## 5. Milestone & Phased Implementation Plan

```mermaid
gantt
    title ECX Batch Email Service Implementation Roadmap
    dateFormat  YYYY-MM-DD
    section Phase 1: Foundation
    Repository setup & Docker compose (Divine)         :p1_1, 2026-11-10, 2d
    PostgreSQL Drizzle schema & migrations (Mary)     :p1_2, 2026-11-10, 2d
    Handlebars engine & Master ECX layout (Blessing)   :p1_3, 2026-11-10, 2d
    section Phase 2: Core Pipeline
    CSV/XLSX streaming parser & validator (Mary)      :p2_1, after p1_2, 3d
    BullMQ queue & Resend adapter (Divine)            :p2_2, after p1_1, 3d
    Campaign CRUD & Dispatch endpoints (Ismail)       :p2_3, after p1_2, 3d
    Core template catalog build (Blessing)            :p2_4, after p1_3, 3d
    section Phase 3: Deliverability & Webhooks
    Webhook receiver & Svix signature verify (Ismail) :p3_1, after p2_3, 3d
    Auto-suppression engine & dedup guard (Mary)      :p3_2, after p2_1, 2d
    Pause/Resume/Cancel & DLQ handling (Divine)       :p3_3, after p2_2, 2d
    section Phase 4: Verification & Pilot
    Single-recipient test send verification (All)     :p4_1, after p3_1, 2d
    500-recipient simulated load test (All)           :p4_2, after p4_1, 2d
    DNS authentication (SPF/DKIM/DMARC) on GO54 (Tayo):p4_3, after p4_2, 2d
```

### Phase 1: Foundation & Scaffold (Target: Days 1–2)
* **Divine:** Scaffolds the repo, Docker Compose (PostgreSQL, Redis), sets up BullMQ scaffolding and Resend client.
* **Mary:** Creates Drizzle schemas (`campaigns`, `templates`, `campaign_recipients`, `suppression_list`).
* **Ismail:** Scaffolds Fastify/Express server, setup routes, error handling, and API key authentication middleware.
* **Blessing:** Sets up template compiler, builds the base branded ECX HTML/CSS layout.

### Phase 2: Ingestion & Queue Pipeline (Target: Days 3–5)
* **Mary:** Implements streaming CSV/XLSX parser with email normalization and deduplication.
* **Divine:** Configures BullMQ worker with rate limiting (10 req/s), exponential backoff, and idempotency keys.
* **Blessing:** Completes the 5 core templates (`application-receipt`, `interview-invitation`, `admission-offer`, `rejection`, `general-announcement`).
* **Ismail:** Builds Campaign CRUD APIs, upload endpoint, and the `POST /dispatch` trigger.

### Phase 3: Webhooks, Control Plane & Resilience (Target: Days 6–8)
* **Ismail:** Builds Resend webhook endpoint with Svix signature verification and status transitions (`DELIVERED`, `BOUNCED`).
* **Mary:** Connects bounce/complaint webhook events to automatic `suppression_list` persistence.
* **Divine:** Implements queue pause/resume/cancel controls and dead-letter queue (DLQ) logging.
* **Blessing:** Integrates plain-text generation and template preview endpoints.

### Phase 4: Testing, Verification & Domain Sign-off (Target: Days 9–10)
* **Simulated Pilot Test:** Ingest test data, verify test email dispatch via `POST /campaigns/:id/test-send`.
* **Load Test:** Trigger a 500-recipient batch to a mail trap or testing sink to confirm rate-limiting and zero dropped jobs.
* **Domain Authentication Release Gate:** Configure SPF, DKIM, and DMARC on GO54 under `ecx.com.ng`. Verify domain in Resend dashboard before production go-live.

---

## 6. Security, Deliverability & Governance

1. **Credential Secrecy:**
   * Resend API keys, Redis passwords, and database credentials must never be committed to git.
   * In local development, developers use `.env.example`. In staging and production, secrets are managed through Oluwafikunayomi Salu (Security Lead) and the Gateway Protocol.
2. **DNS Authentication (Production Gate):**
   * **SPF:** Add TXT record for `ecx.com.ng` including Resend mail servers.
   * **DKIM:** Add Resend CNAME / TXT public keys to GO54 DNS.
   * **DMARC:** Configure TXT record `_dmarc.ecx.com.ng` with policy `v=DMARC1; p=none; rua=mailto:dmarc@ecx.com.ng`.
3. **Data Privacy & Access Control:**
   * Recipient phone numbers, applicant answers, and internal notes are sensitive student data. Access to campaign lists is restricted to authenticated executive API tokens.
   * Unsubscribe links must be honored instantly and cannot require user login to complete.

---

## 7. Sign-off & Document Approval

| Role | Name | Status |
| :--- | :--- | :--- |
| **Development Team Lead (Product Owner)** | Eyitayo Obembe | **Approved for Implementation** |
| **Distributed Systems & Email Lead (Project Lead)** | Divine Valentine Owai | **Pending Review** |
| **Backend Data & Ingestion Lead** | Mary Adelaja | **Pending Review** |
| **Tooling & API Specialist** | Ismail Olaiwon | **Pending Review** |
| **Dynamic Email Templating Lead** | Chikairo Blessing | **Pending Review** |
