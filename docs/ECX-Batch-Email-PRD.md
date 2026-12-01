# ECX 7.0 Batch Email Service — Product Requirements Document (PRD)
# ECX 7.0 Batch Email Service — Product Requirements Document (PRD)

**Version:** 1.1 — Full-Stack & UI Specification Update  
**Date:** November 9, 2026 (Africa/Lagos)  
**Product Owner:** Eyitayo Obembe, ECX 7.0 Development Team Lead  
**Project Lead:** Divine Valentine Owai, Distributed Systems & Email Lead  
**Engineers Assigned:** Mary Adelaja, Ismail Olaiwon, Chikairo Blessing, Adekanye Olumide (Design & UI Collaboration)  
**File Location:** `ECX-Batch-Email-PRD.md`  

---

## 1. Executive Summary & Context

### 1.1 Background & The "Why"
In previous editions of the Engineering Career Expo (ECX), mass communications (application receipts, interview invitations, onboarding notices, event broadcasts) were managed either manually or via brittle Gmail API schedulers. In the ECX 6.0 handover, outgoing Lead Teslim Sadiq identified this as the single largest operational friction point for the organization: chairpersons and track leads were forced to spend hours manually copying and sending individual emails or dealing with crashed mail merges that hit Google daily sending limits.

His explicit handover recommendation was:
> *"I believe you should jump on this. It makes the work of the chairpersons easy cos they don't have to manually send hundreds of mails. Should be your top priority project."*

### 1.2 Mission Statement
The **ECX Batch Email Service** is a decoupled, fault-tolerant, high-throughput email broadcast and transactional delivery system. It features a modern, accessible web dashboard built with **React, Tailwind CSS, and shadcn/ui** for chairpersons and track leads, backed by a robust asynchronous API and queue pipeline that ingests multi-track spreadsheets, validates and deduplicates recipients, compiles dynamic track-branded HTML templates, and dispatches bulk emails through an asynchronous, rate-limited queue with delivery, bounce, and complaint tracking.

### 1.3 Key Architectural Decisions
1. **Frontend Dashboard (shadcn/ui & Tailwind CSS):** A dedicated, responsive web client in `apps/web` engineered with **shadcn/ui** and Tailwind CSS. Provides non-technical chairpersons with drag-and-drop file upload, live visual template preview, test-send verification dialogs, and real-time delivery telemetry.
2. **Email Service Provider (ESP):** **Resend API** is selected for initial development and MVP deployment. The provider abstraction layer remains decoupled so that swapping to AWS SES in the future requires only updating the transport adapter.
3. **DNS & Deliverability Strategy:** Initial development and test dispatches run using verified Resend sandbox/domain keys. Production-wide broadcasts under `@ecx.com.ng` will be unlocked once SPF, DKIM, and DMARC (`v=DMARC1; p=none`) DNS records are configured on GO54.
4. **Queue Architecture:** Redis + **BullMQ** running in Node.js/TypeScript (`apps/api`) to guarantee atomic queue operations, strict token-bucket rate-limiting, exponential backoff, worker concurrency isolation, and dead-letter queue (DLQ) containment.
5. **Data Persistence:** PostgreSQL with Drizzle ORM to maintain campaigns, recipient logs, delivery states, and suppression lists.

---

## 2. Goals & Success Metrics

### 2.1 Core Objectives
1. **Zero Technical Barriers for Chairpersons:** Chairpersons and track leads can dispatch multi-track broadcasts independently from an intuitive shadcn/ui dashboard without touching code, curl, or Postman.
2. **Zero Google Account Penalties:** Completely eliminate reliance on personal/executive Gmail accounts for batch communications.
3. **Guaranteed Delivery & Non-Duplication:** Ensure that even if a server process restarts mid-dispatch, no recipient receives a duplicate email, and no unsent jobs are dropped.
4. **Provider Limit Adherence:** Automatically throttle outbound dispatch to strictly honor the configured Resend rate limits (e.g., 2–10 requests/second).
5. **Automated Hygiene (Suppression):** Automatically catch hard bounces and spam complaints via webhooks and record them into a persistent suppression table to protect domain sender reputation.
6. **Clear Operational Visibility:** Provide real-time campaign statistics: total recipients, queued, sent, delivered, bounced, and failed counts.

### 2.2 Success Metrics
* **Chairperson Usability:** Under 3 minutes to upload a recipient CSV/XLSX, select a template, trigger a test send to verify rendering, and launch the broadcast.
* **Throughput:** Capable of dispatching 1,000 personalized emails within 5 minutes without tripping provider 429 rate limit errors.
* **Idempotency Guarantee:** 100% duplicate prevention on retries and network errors.
* **Bounce Rate Target:** Below 2% bounce rate via strict upload pre-validation and automatic suppression.
* **Failure Recovery Time:** Zero manual database interventions required to recover from worker restarts.

---

## 3. System Architecture & High-Level Flow

```
[ Chairperson / Track Lead ]
          │
          │ 1. Web Dashboard (React + Tailwind + shadcn/ui)
          ▼
   ┌──────────────────────────────────────────────────────────┐
   │              FRONTEND DASHBOARD (apps/web)               │
   │  • File Upload Drag-and-Drop (CSV/XLSX)                  │
   │  • Template Selector & Live Preview Card                 │
   │  • Test-Send Verification Modal (shadcn/ui Dialog)       │
   │  • Real-Time Dispatch & Bounce Analytics (shadcn Cards)  │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 2. Authenticated REST API Calls
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │             REST API LAYER (apps/api - Ismail)           │
   │  • Campaign Management        • Dispatch & Pause Flow    │
   │  • Recipient Query APIs       • Webhook Receiver         │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 3. Ingestion & Validation
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │              DATA INGESTION PIPELINE (Mary)              │
   │  • Stream CSV/XLSX Parser     • Email Regex & Normalizer │
   │  • Deduplication Engine       • Suppression Check        │
   │  • PostgreSQL Batch Insert (Drizzle ORM)                 │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 4. Enqueue Jobs
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │            DISTRIBUTED QUEUE WORKER (Divine)             │
   │  • BullMQ Queue Pipeline      • Token-Bucket Throttling  │
   │  • Idempotent Job Keys        • Exponential Backoff      │
   │  • Dead-Letter Queue (DLQ)    • Graceful Shutdown        │
   └────────────┬─────────────────────────────▲───────────────┘
                │                             │
                │ 5. Fetch & Compile          │
                ▼                             │
   ┌───────────────────────────┐              │
   │   TEMPLATE ENGINE (Bless) │              │
   │  • Handlebars / MJML      │              │
   │  • Branded ECX Layouts    │              │
   │  • Variable Interpolation │              │
   │  • Plaintext Fallback     │              │
   └────────────┬──────────────┘              │
                │                             │
                │ 6. Rendered HTML + Text     │
                ▼                             │
   ┌──────────────────────────────────────────┴───────────────┐
   │                   RESEND API GATEWAY                     │
   │            (Transactional Email Provider)                │
   └────────────────────────┬─────────────────────────────────┘
                            │
                            │ 7. Outbound Dispatch
                            ▼
                   [ Recipient Inboxes ]
                            │
                            │ 8. Webhook Callbacks (Delivered, Bounced, Opened)
                            ▼
   ┌──────────────────────────────────────────────────────────┐
   │              WEBHOOK PROCESSING (Ismail)                 │
   │  • Svix Signature Verification                           │
   │  • Status Updates (SENT -> DELIVERED / BOUNCED)          │
   │  • Auto-Suppression Insertion (Mary's DB Schema)         │
   └──────────────────────────────────────────────────────────┘
```

---

## 4. Frontend & UI Requirements (shadcn/ui)

The frontend application lives in `apps/web` and is styled with **shadcn/ui** and **Tailwind CSS**.

### 4.1 UI Component Architecture
The dashboard uses the following shadcn/ui components:
* `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`: Container structures for campaign details, metric counters, and upload boxes.
* `Button`: Primary actions (Dispatch, Test Send, Pause, Cancel, Upload).
* `Dialog`, `DialogTrigger`, `DialogContent`, `DialogHeader`, `DialogFooter`: Test-send modal, confirmation before bulk dispatch, and row error viewer.
* `Table`, `TableHeader`, `TableRow`, `TableHead`, `TableBody`, `TableCell`: Paginated recipient logs, campaign history, and suppression lists.
* `Badge`: Visual status tags (`QUEUED`, `PROCESSING`, `COMPLETED`, `PAUSED`, `BOUNCED`, `DELIVERED`).
* `Progress`: Real-time percentage progress bar of dispatched emails during active campaigns.
* `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent`: Switching between Campaign Creator, Template Preview, Ingestion Logs, and Suppression List.
* `Select`, `Input`, `Label`: Form controls for sender profile, campaign title, subject line, and track classification.
* `Sonner` / `Toast`: Interactive user alerts for upload success, test-send confirmations, and API error toasts.

### 4.2 Key User Flows & Interfaces
1. **Flow 1: New Campaign & File Ingestion**
   * Chairperson inputs Campaign Title, Subject Line (with variable autocomplete `{{name}}`), and chooses Sender Identity.
   * File Uploader accepts `.csv` or `.xlsx` files with a drag-and-drop zone.
   * Ingestion summary card surfaces valid recipient count, duplicate count, and malformed rows.
2. **Flow 2: Template Selection & Preview**
   * Chairperson selects an email template from the dropdown.
   * A side-by-side live preview card renders the HTML template dynamically populated with row #1 applicant data from the uploaded file.
3. **Flow 3: Test Send & Pre-Flight Verification**
   * Before blasting the entire list, clicking "Test Send" opens a shadcn `Dialog`.
   * User enters their own email address. The backend compiles the template with dummy variables and dispatches a single test email through Resend.
   * Upon receiving confirmation, the "Launch Broadcast" button unlocks.
4. **Flow 4: Live Campaign Monitor**
   * During dispatch, the page renders 4 metric cards:
     * **Total Recipient Count**
     * **Delivered Count (Green Badge)**
     * **Bounced / Suppressed Count (Red/Yellow Badge)**
     * **Progress Percentage Bar**
   * Controls available: Pause Campaign, Resume Campaign, or Abort/Cancel Campaign.

---

## 5. Detailed Team Workstream Allocations

```mermaid
graph TD
    subgraph Frontend ["Adekanye Olumide & Team (Frontend Dashboard)"]
        UI1[shadcn/ui Initialization & Theme]
        UI2[Spreadsheet Upload & Ingestion UI]
        UI3[Live Template Preview Widget]
        UI4[Campaign Dispatch & Telemetry Monitor]
    end

    subgraph Lead ["Divine Valentine Owai (Project Lead & Distributed Systems)"]
        D1[Monorepo Architecture & BullMQ Queue]
        D2[Redis Worker & Token Rate Limiting]
        D3[Resend Transport Adapter]
        D4[DLQ, Backoff & Error Containment]
    end

    subgraph Data ["Mary Adelaja (Backend Data & Ingestion Lead)"]
        M1[PostgreSQL Schema & Drizzle Migrations]
        M2[CSV/XLSX Streaming Parser]
        M3[Data Sanitization & Normalizer]
        M4[Deduplication & Suppression Guard]
    end

    subgraph API ["Ismail Olaiwon (Tooling & API Specialist)"]
        I1[Campaign CRUD & Status Endpoints]
        I2[Dispatch, Pause, Resume, Cancel Controls]
        I3[Test Dispatch Endpoint]
        I4[Resend Webhook & Svix Signature Verify]
    end

    subgraph Templates ["Chikairo Blessing (Dynamic Templating Lead)"]
        B1[Handlebars/MJML Template Engine]
        B2[Responsive ECX Master Layout]
        B3[Core Pre-built Template Catalog]
        B4[Context Token Interpolation & Fallback]
    end

    UI1 --> UI2
    UI2 -.-> I1
    M1 -.-> I1
    D1 -.-> I2
    B1 -.-> D1
```

---

### 5.1 Divine Valentine Owai — Project Lead & Distributed Systems

**Role:** Distributed Systems Architect & Project Lead  
**Accountability:** System uptime, worker stability, queue throughput, provider rate limit adherence, and engineering coordination.

#### Detailed Responsibilities & Deliverables:
1. **Monorepo Architecture & Engineering Standards:**
   * Configure project structure (`apps/api` and `apps/web`), shared TypeScript settings, Docker environment (`compose.yaml` with Redis and PostgreSQL).
   * Unblock teammates, review pull requests, and ensure contract compatibility between API endpoints and UI state.
2. **BullMQ Queue Engine Architecture:**
   * Design and instantiate the core BullMQ Queue: `email-dispatch-queue`.
   * Configure worker concurrency controls (defaulting to 5 concurrent workers per instance).
   * Implement **Token-Bucket Throttling / Rate Limiting**: Configure BullMQ rate limiter (e.g. `limiter: { max: 10, duration: 1000 }` to enforce an absolute ceiling of 10 requests per second to Resend).
3. **Idempotency & Duplicate Prevention:**
   * Generate deterministic BullMQ `jobId`s formatted as:  
     `jobId = `campaign_${campaignId}_recipient_${recipientId}_attempt_${hash}`.
   * Guarantee that duplicate emails are mathematically impossible.
4. **Retry Strategies & Backoff:**
   * Configure worker retry strategies using exponential backoff:  
     `attempts: 4, backoff: { type: 'exponential', delay: 3000 }`.
   * Differentiate between retryable errors (network timeouts, blips, provider 429/500/503 responses) and non-retryable errors (invalid syntax, 400 client errors).
5. **Dead-Letter Queue (DLQ) & Failure Handling:**
   * Establish a dead-letter queue (`email-dispatch-dlq`) for jobs that exceed maximum retry attempts.
   * Persist stack traces and final error payloads back into the recipient database log.
6. **Resend SDK Adapter:**
   * Wrap the official `@resend/node` client into a dedicated transport service with a mock mode for local testing.

---

### 5.2 Mary Adelaja — Backend Data & Ingestion Lead

**Role:** Backend Data & Ingestion Lead  
**Accountability:** Database schema design, file upload streaming, data sanitization, deduplication, and suppression logic.

#### Detailed Responsibilities & Deliverables:
1. **Relational Database Modeling (PostgreSQL + Drizzle ORM):**
   * `campaigns` table: metadata, sender identity, status enum, total/sent/delivered/bounced counts.
   * `templates` table: layout, dynamic tokens, subject lines.
   * `campaign_recipients` table: individual emails, names, dynamic JSONB metadata, statuses (`PENDING`, `SENT`, `DELIVERED`, `BOUNCED`), Resend message IDs.
   * `suppression_list` table: emails blacklisted due to hard bounces, complaints, or unsubscribes.
2. **Streaming File Upload & Parser Engine:**
   * Build multipart file upload ingestion supporting `.csv` and `.xlsx` (legacy `.xls` deferred).
   * Implement streaming parsing using `csv-parser` and `exceljs` streaming readers so that importing lists with 10,000+ rows consumes minimal memory.
3. **Data Sanitization & Validation Pipeline:**
   * Email sanitization: lowercase trimming, strict RFC 5322 regex validation.
   * Dynamic column mapping: map arbitrary headers into `metadata` JSONB.
4. **Intelligent Deduplication & Suppression Filter:**
   * Intra-file deduplication (removing duplicate rows within the file).
   * Cross-checking against `suppression_list` table to auto-exclude bounced addresses.
5. **Ingestion Audit Response Object:**
   * Returns parsed count, valid count, duplicates skipped, and row-level errors for the shadcn/ui frontend to display in the table dialog.

---

### 5.3 Ismail Olaiwon — Tooling & API Specialist

**Role:** Tooling & API Specialist  
**Accountability:** REST API lifecycle, control-plane endpoints, test dispatches, secure webhook reception, signature verification, and delivery tracking.

#### Detailed Responsibilities & Deliverables:
1. **Campaign Management API (`/api/v1/campaigns`):**
   * `POST /api/v1/campaigns` — Create a new campaign.
   * `GET /api/v1/campaigns` — Paginated list of campaigns with status and date filters.
   * `GET /api/v1/campaigns/:id` — Full campaign progress details, counts, and timing.
   * `PATCH /api/v1/campaigns/:id` — Update draft metadata.
   * `DELETE /api/v1/campaigns/:id` — Delete draft campaign.
2. **Recipient Attachment & Audience APIs:**
   * `POST /api/v1/campaigns/:id/recipients/upload` — Multipart endpoint receiving Mary's CSV/XLSX parser stream.
   * `GET /api/v1/campaigns/:id/recipients` — Paginated recipient query with status filter (`?status=BOUNCED`).
3. **Dispatch & Execution Control Endpoints:**
   * `POST /api/v1/campaigns/:id/dispatch` — Core trigger: validates prerequisites, enqueues jobs into BullMQ.
   * `POST /api/v1/campaigns/:id/test-send` — Dispatches a single test email with sample variables to the chairperson's inbox.
   * `POST /api/v1/campaigns/:id/pause` — Pause the active queue.
   * `POST /api/v1/campaigns/:id/resume` — Resume a paused queue.
   * `POST /api/v1/campaigns/:id/cancel` — Drain pending queue jobs and cancel remaining recipients.
4. **Resend Webhook Ingestion (`POST /api/v1/webhooks/resend`):**
   * Secure endpoint using **Svix signature verification** headers (`svix-id`, `svix-timestamp`, `svix-signature`).
   * Idempotent event handling.
   * Transitions status on events: `email.delivered`, `email.bounced`, `email.complained`, `email.opened`, `email.clicked`.
   * Automatically persists hard bounces to `suppression_list`.
5. **Suppression Management APIs:**
   * `GET`, `POST`, `DELETE /api/v1/suppression`.

---

### 5.4 Chikairo Blessing — Dynamic Email Templating Lead

**Role:** Dynamic Email Templating & Content Specialist  
**Accountability:** Template engine setup, mobile-responsive email layouts, dynamic variable interpolation, and production email template catalog.

#### Detailed Responsibilities & Deliverables:
1. **Handlebars / MJML Template Engine:**
   * Build the template rendering module using Handlebars with strict XSS escaping.
   * Helpers: `formatDate`, `capitalize`, `ifEquals`, `default`.
2. **Master ECX 7.0 Layout (`layouts/main.hbs`):**
   * High-res branded logo header, content container, and universal CAN-SPAM compliant footer with one-click unsubscribe token `{{unsubscribe_url}}`.
3. **Core Pre-Built Template Catalog:**
   * `application-receipt`: Confirms receipt of application submissions.
   * `interview-invitation`: Personalized with track, date, time WAT, and Google Meet URL.
   * `admission-offer`: Official congratulatory acceptance letter.
   * `rejection-encouragement`: Respectful decline with community invite links.
   * `general-announcement`: Chairperson broadcasts and webinar announcements.
4. **Plaintext Fallback Generator:**
   * Automated conversion to clean, readable ASCII `text/plain` alternatives.
5. **Template Preview API:**
   * Endpoint returning rendered HTML given template ID and sample JSON context for the shadcn/ui live preview frame.

---

## 6. Milestone & Phased Implementation Plan

```mermaid
gantt
    title ECX Batch Email Service Implementation Roadmap
    dateFormat  YYYY-MM-DD
    section Phase 1: Foundation & Scaffold
    Monorepo setup & shadcn/ui init (Divine & Tayo)   :p1_1, 2026-11-10, 2d
    PostgreSQL Drizzle schema & migrations (Mary)     :p1_2, 2026-11-10, 2d
    Handlebars engine & Master ECX layout (Blessing)   :p1_3, 2026-11-10, 2d
    section Phase 2: Core Pipeline & UI
    CSV/XLSX streaming parser & validator (Mary)      :p2_1, after p1_2, 3d
    BullMQ queue & Resend adapter (Divine)            :p2_2, after p1_1, 3d
    Campaign CRUD & Dispatch endpoints (Ismail)       :p2_3, after p1_2, 3d
    Core template catalog build (Blessing)            :p2_4, after p1_3, 3d
    shadcn/ui Campaign & Uploader screens (Web team)  :p2_5, after p1_1, 3d
    section Phase 3: Deliverability, Webhooks & Telemetry
    Webhook receiver & Svix signature verify (Ismail) :p3_1, after p2_3, 3d
    Auto-suppression engine & dedup guard (Mary)      :p3_2, after p2_1, 2d
    Pause/Resume/Cancel & DLQ handling (Divine)       :p3_3, after p2_2, 2d
    Real-time progress telemetry dashboard (Web team) :p3_4, after p2_5, 2d
    section Phase 4: Verification & Pilot
    Single-recipient test send verification (All)     :p4_1, after p3_1, 2d
    500-recipient simulated load test (All)           :p4_2, after p4_1, 2d
    DNS authentication (SPF/DKIM/DMARC) on GO54 (Tayo):p4_3, after p4_2, 2d
```

---

## 7. Security, Deliverability & Governance

1. **Credential Secrecy:** Resend API keys, Redis passwords, and DB credentials remain in `.env` and are never committed.
2. **DNS Authentication Release Gate:** SPF, DKIM, and DMARC configured on GO54 under `ecx.com.ng` before production broadcasts.
3. **Data Privacy & Authorization:** Campaign lists and student emails require bearer authentication. Unsubscribe tokens are instant and frictionless.

---

## 8. Sign-off & Document Approval

| Role | Name | Status |
| :--- | :--- | :--- |
| **Development Team Lead (Product Owner)** | Eyitayo Obembe | **Approved for Implementation** |
| **Distributed Systems & Email Lead (Project Lead)** | Divine Valentine Owai | **Pending Review** |
| **Backend Data & Ingestion Lead** | Mary Adelaja | **Pending Review** |
| **Tooling & API Specialist** | Ismail Olaiwon | **Pending Review** |
| **Dynamic Email Templating Lead** | Chikairo Blessing | **Pending Review** |
