# ECX 7.0 Batch Email Service — Project Structure & Team Ownership

**Architecture Version:** 2.0 (Serverless Queue Architecture: Upstash QStash + Resend Batch + Managed Pooled PostgreSQL via Drizzle ORM)  
**Document Status:** Approved Architecture Plan  
**Target Date:** November 2026 (Africa/Lagos)  
**System Source of Truth:** `ECX-Batch-Email-PRD-v2.md` & Production Database Schema (10 Tables)  
**Ownership Revised:** 2 December 2026, at the start of Sprint 2. Divine Valentine Owai takes over dynamic templating from Eyitayo Obembe, who continues as Product Owner. Kenzy joins as the frontend owner, replacing Adekanye Olumide & Team. See Section 3.

---

## 1. Overview & Architectural Principles

The ECX 7.0 Batch Email Service is a decoupled, serverless broadcast and transactional email delivery system. It eliminates all always-on servers (no dedicated EC2, no long-lived BullMQ workers, no self-hosted Redis) in favor of managed, event-driven infrastructure.

### Core Architectural Axioms
1. **Coupled to No Servers:** QStash acts as the external clock and HTTP push courier; PostgreSQL is the sole durable source of truth.
2. **Chunk-Level Batch Dispatch:** The dispatch unit is a chunk of up to 100 recipients sent in a single `POST /emails/batch` call to Resend, honoring provider rate limits via QStash Flow Control (`resend-global`).
3. **Four-Layered Idempotency:**
   - Layer 1: QStash Deduplication ID per chunk and epoch (`chunk_{chunkId}_e{epoch}`).
   - Layer 2: PostgreSQL transactional claim lease on `dispatch_chunks`.
   - Layer 3: Resend `Idempotency-Key` (`ecx/{campaignId}/chunk-{chunkId}`) stable across attempts.
   - Layer 4: Frozen `send_set` persisted at first claim to prevent payload drift.
4. **Strict Separation of Route Classes:**
   - `/api/v1/*`: Public control-plane and management routes protected by Bearer authentication.
   - `/internal/jobs/*`: Private job webhook targets protected strictly by QStash cryptographic signatures (`Upstash-Signature`).
   - `/api/v1/webhooks/*`: Event ingestion endpoint protected strictly by Svix signature headers.

---

## 2. Monorepo Directory & Folder Structure

```
ecx-batch-email/
├── .env.example                          # Monorepo environment template
├── .gitignore
├── compose.yaml                          # LOCAL DEV ONLY: PostgreSQL & QStash local dev server
├── package.json                          # Workspace root configuration (apps/api, apps/web)
├── tsconfig.json                         # Root TypeScript shared compiler configuration
│
├── docs/                                 # Project documentation, specifications & runbooks
│   ├── ECX-Batch-Email-PRD-v2.md         # Authoritative PRD v2.0
│   ├── ECX-Batch-Email-PRD.md            # Legacy PRD v1.1 (for historical context)
│   ├── schema-10-tables.pdf              # Production database schema specification
│   ├── PROJECT_STRUCTURE_AND_OWNERSHIP.md # THIS FILE: Folder structure & module ownership
│   └── architecture/                     # Architecture decision records & sequence flows
│       └── dispatch-flow.md              # Detailed state machine & bisect error flows
│
├── apps/
│   ├── api/                              # Stateless Serverless Backend API & Job Routes
│   │   ├── drizzle.config.ts             # Drizzle Kit configuration (Postgres connection)
│   │   ├── package.json                  # API dependencies (Express/Hono/Serverless, Drizzle, Resend, etc.)
│   │   ├── tsconfig.json                 # API TypeScript config
│   │   ├── src/
│   │   │   ├── index.ts                  # Server entrypoint / Serverless handler export
│   │   │   │
│   │   │   ├── config/                   # Validated Environment & Constants
│   │   │   │   ├── env.ts                # Zod-validated environment schema
│   │   │   │   └── constants.ts          # Flow control, batch limits, lease durations
│   │   │   │
│   │   │   ├── db/                       # Database Layer (10 Tables)
│   │   │   │   ├── client.ts             # Pooled connection client (HTTP/Pooler compatible)
│   │   │   │   ├── schema.ts             # 10 Drizzle table definitions & PostgreSQL enums
│   │   │   │   └── migrations/           # Generated SQL migration files
│   │   │   │       ├── meta/             # Drizzle migration journal & snapshots
│   │   │   │       └── 0000_init.sql     # Base migration (10 tables, enums, indexes)
│   │   │   │
│   │   │   ├── api/                      # HTTP Routing & Controller Layer
│   │   │   │   ├── middlewares/          # Request validation & authentication
│   │   │   │   │   ├── auth.ts           # Bearer token & role-based access control (RBAC)
│   │   │   │   │   ├── qstash-verify.ts  # Upstash raw-body signature verification (current/next keys)
│   │   │   │   │   ├── svix-verify.ts    # Resend webhook Svix signature verification
│   │   │   │   │   ├── error-handler.ts  # Global error handler (handles HTTP 489 non-retryable)
│   │   │   │   │   └── rate-limiter.ts   # Public API endpoint rate limiting
│   │   │   │   │
│   │   │   │   └── routes/               # Route endpoints
│   │   │   │       ├── v1/               # Public Control-Plane Routes (/api/v1)
│   │   │   │       │   ├── auth.ts       # Login, session verification, token revocation
│   │   │   │       │   ├── campaigns.ts  # Campaign CRUD, pause, resume, cancel, retry-failed
│   │   │   │       │   ├── dispatch.ts   # Dispatch pre-flight validation & chunk planning
│   │   │   │       │   ├── ingestion.ts  # Spreadsheet upload (4MB cap) & streaming parse
│   │   │   │       │   ├── templates.ts  # Template listing, version retrieval, live preview
│   │   │   │       │   ├── suppression.ts# Suppression list CRUD (with soft removal)
│   │   │   │       │   ├── unsubscribe.ts# Public signed one-click unsubscribe endpoint
│   │   │   │       │   └── webhooks.ts   # Resend Svix webhook receiver (forward-only transitions)
│   │   │   │       │
│   │   │   │       └── internal/         # Private QStash Job Routes (/internal/jobs)
│   │   │   │           ├── send-chunk.ts # Signed handler: claim lease, render, Resend batch, commit
│   │   │   │           ├── chunk-failed.ts # Final failure callback from QStash DLQ
│   │   │   │           └── watchdog.ts   # Stuck-chunk recovery & campaign counter reconciliation
│   │   │   │
│   │   │   ├── services/                 # Domain Business Logic
│   │   │   │   ├── queue/                # QStash Queue & Job Orchestration
│   │   │   │   │   ├── qstash-client.ts  # Upstash QStash client initialization
│   │   │   │   │   ├── publisher.ts      # Chunk batch-publisher with dedup IDs & flow control
│   │   │   │   │   ├── chunk-lease.ts    # Postgres conditional claim/lease state machine
│   │   │   │   │   └── watchdog-service.ts# Campaign state auditor & stuck chunk recovery
│   │   │   │   │
│   │   │   │   ├── email/                # Resend & Deliverability Adapter
│   │   │   │   │   ├── resend-client.ts  # Resend SDK instance (scoped sending key)
│   │   │   │   │   ├── batch-adapter.ts  # Batch dispatcher, bisect validation error logic
│   │   │   │   │   └── mock-adapter.ts   # Local & CI mock transport (no live email dispatch)
│   │   │   │   │
│   │   │   │   ├── ingestion/            # File Parsing & Data Hygiene
│   │   │   │   │   ├── streaming-parser.ts # CSV / XLSX streaming reader (memory-safe, 4MB cap)
│   │   │   │   │   ├── sanitization.ts   # Address normalization, lower-casing, RFC validation
│   │   │   │   │   ├── deduplication.ts  # Intra-file duplicate removal
│   │   │   │   │   ├── suppression-guard.ts # Suppression check (upload-time & send-time recheck)
│   │   │   │   │   └── chunk-planner.ts  # Transactional chunk planning query (100 recipients max)
│   │   │   │   │
│   │   │   │   ├── templates/            # Dynamic Email Templating Engine
│   │   │   │   │   ├── compiler.ts       # MJML pre-compiler (compiled at save/publish time)
│   │   │   │   │   ├── renderer.ts       # Fast Handlebars interpolation over precompiled HTML
│   │   │   │   │   ├── helpers.ts        # Handlebars helpers (formatDate, capitalize, ifEquals, default)
│   │   │   │   │   ├── master-layout.ts  # Universal ECX branded layout with dynamic track colors
│   │   │   │   │   ├── plaintext.ts      # Plaintext fallback generator
│   │   │   │   │   └── catalog/          # Pre-built standard templates
│   │   │   │   │       ├── application-receipt.ts
│   │   │   │   │       ├── interview-invitation.ts
│   │   │   │   │       ├── admission-offer.ts
│   │   │   │   │       ├── rejection-encouragement.ts
│   │   │   │   │       └── general-announcement.ts
│   │   │   │   │
│   │   │   │   └── webhooks/             # Delivery Event Ingestion
│   │   │   │       ├── event-ledger.ts   # Idempotent write to webhook_events
│   │   │   │       └── state-machine.ts  # Forward-only recipient transitions & auto-suppression
│   │   │   │
│   │   │   └── types/                    # Backend TypeScript Type Definitions
│   │   │       ├── qstash.ts             # QStash payload and header types
│   │   │       ├── campaign.ts           # Campaign domain models and DTOs
│   │   │       └── ingestion.ts          # Audit response object and parse stream types
│   │   │
│   │   └── tests/                        # Backend Test Suite
│   │       ├── unit/                     # Unit tests for pure functions (renderer, parser, validator)
│   │       ├── integration/              # Endpoint integration tests (auth, signatures, webhooks)
│   │       ├── spikes/                   # Phase 1 QStash & Resend batch verification spike
│   │       └── fault-injection/          # Phase 4 resilience tests (kill-after-send, duplicate delivery)
│   │
│   └── web/                              # Chairperson Web Dashboard (React + Vite + shadcn/ui)
│       ├── index.html                    # Single-page application root
│       ├── package.json                  # Web dependencies (React, Vite, TanStack Query, Tailwind, shadcn)
│       ├── tsconfig.json                 # Web TypeScript configuration
│       ├── vite.config.ts                # Vite dev server and proxy configuration
│       ├── tailwind.config.js            # Tailwind styling with ECX color palette & track tokens
│       ├── components.json               # shadcn/ui component configuration
│       │
│       └── src/
│           ├── main.tsx                  # React entry point with TanStack Query Provider
│           ├── App.tsx                   # Main layout and view routing
│           ├── index.css                 # Global styles and Tailwind directives
│           │
│           ├── api/                      # Frontend API Client
│           │   ├── client.ts             # Axios/Fetch client configured with base URL & Bearer auth
│           │   ├── campaigns.ts          # Campaign queries and mutation hooks
│           │   ├── templates.ts          # Template listing and preview fetchers
│           │   └── suppression.ts        # Suppression list query and delete hooks
│           │
│           ├── components/
│           │   ├── ui/                   # Reusable shadcn/ui Primitive Components
│           │   │   ├── badge.tsx
│           │   │   ├── button.tsx
│           │   │   ├── card.tsx
│           │   │   ├── dialog.tsx
│           │   │   ├── input.tsx
│           │   │   ├── label.tsx
│           │   │   ├── progress.tsx
│           │   │   ├── select.tsx
│           │   │   ├── table.tsx
│           │   │   ├── tabs.tsx
│           │   │   └── toast.tsx
│           │   │
│           │   ├── layout/               # Shell & Navigation
│           │   │   ├── navbar.tsx        # Top header with track context & user info
│           │   │   └── page-header.tsx   # Common page title, action buttons, breadcrumbs
│           │   │
│           │   ├── ingestion/            # Flow 1: Upload & Data Ingestion
│           │   │   ├── file-dropzone.tsx # Drag-and-drop file upload with 4MB cap warning
│           │   │   ├── column-mapper.tsx # Column mapping UI (email, name, track, merge fields)
│           │   │   └── audit-dialog.tsx  # Ingestion audit modal showing summary & row issues (max 500)
│           │   │
│           │   ├── templates/            # Flow 2: Template Selection & Preview
│           │   │   ├── template-picker.tsx # Catalog grid / selector
│           │   │   └── live-preview.tsx    # Live sandboxed preview frame with variable sample data
│           │   │
│           │   ├── dispatch/             # Flow 3: Pre-Flight & Test Send
│           │   │   ├── test-send-modal.tsx # Test send dialog (sends single sample to tester's inbox)
│           │   │   └── dispatch-dialog.tsx # Final confirmation: chunk count, recipient count, ETA
│           │   │
│           │   ├── monitor/              # Flow 4: Live Campaign Monitor & Polled Telemetry
│           │   │   ├── stats-cards.tsx   # Total, Delivered, Bounced, Suppressed, In-Flight cards
│           │   │   ├── progress-bar.tsx  # Dynamic progress bar driven by polled database counters
│           │   │   ├── attention-card.tsx# "Needs Attention" card (failed chunks, NEEDS_REVIEW, retry action)
│           │   │   └── control-panel.tsx # Pause, Resume, Cancel buttons with in-flight batch indicators
│           │   │
│           │   └── suppression/          # Suppression Management
│           │       ├── suppression-table.tsx # Searchable, filterable suppression list
│           │       └── add-suppression-modal.tsx # Manual suppression entry dialog
│           │
│           ├── hooks/                    # Custom React Hooks
│           │   ├── use-campaign-telemetry.ts # 3-second short-interval polling with TanStack Query
│           │   └── use-auth.ts           # Authentication session context
│           │
│           └── lib/                      # Utilities & Constants
│               ├── utils.ts              # shadcn `cn` utility
│               └── status-badges.ts      # Color & label mappings for campaign/recipient/chunk badges
```

---

## 3. Team Member Workstream Allocations & Ownership Matrix

Each team member has single-point accountability for specific functional areas and physical files within the codebase.

```mermaid
graph TD
    subgraph Divine ["Divine Valentine Owai (Project Lead & Distributed Systems)"]
        D1["Monorepo Setup & Serverless Config"]
        D2["QStash Publisher & Flow Control"]
        D3["send-chunk Handler & Resend Batch Adapter"]
        D4["Lease Locking & Watchdog Recovery"]
        D5["Phase 1 Spike & Fault-Injection Suite"]
    end

    subgraph Mary ["Mary Adelaja (Backend Data & Ingestion Lead)"]
        M1["Drizzle ORM Schema (10 Tables)"]
        M2["Streaming Parser (CSV/XLSX, 4MB Cap)"]
        M3["Strict Address Validation & Sanitization"]
        M4["Suppression Guard (Upload & Send-Time)"]
        M5["Chunk Planner Query"]
    end

    subgraph Ismail ["Ismail Olaiwon (Tooling & API Specialist)"]
        I1["Public REST API (/api/v1/campaigns)"]
        I2["Control Endpoints (Dispatch, Pause, Resume)"]
        I3["Signature Middlewares (QStash & Svix)"]
        I4["Webhook Receiver & Event Ledger"]
        I5["Suppression & Unsubscribe Endpoints"]
    end

    subgraph Templates ["Divine Valentine Owai (Dynamic Templating, from Eyitayo, Dec 2026)"]
        T1["Handlebars Engine & MJML Precompiler"]
        T2["Master ECX Layout & Track Styling"]
        T3["Template Catalog & Plaintext Fallback"]
        T4["Deterministic renderChunk Function"]
        T6["Template CRUD & Live Preview API"]
    end

    subgraph Eyitayo ["Eyitayo Obembe (Product Owner)"]
        P1["Product Decisions & Prioritisation"]
        P2["Sprint Acceptance"]
        T5["DNS Authentication (SPF/DKIM/DMARC)"]
    end

    subgraph Frontend ["Kenzy (Frontend & UI, from Dec 2026)"]
        A1["shadcn/ui Dashboard Architecture"]
        A2["Flow 1: File Dropzone & Ingestion Audit"]
        A3["Flow 2: Template Picker & Live Preview"]
        A4["Flow 3: Test Send & Dispatch Confirmation"]
        A5["Flow 4: Polled Telemetry & Action Controls"]
    end

    M1 --> D3
    M5 --> D2
    T4 --> D3
    D2 --> I2
    I3 --> D3
    A1 --> A2
    A2 -.-> I1
```

### 3.1 Divine Valentine Owai — Project Lead & Distributed Systems
* **Role Accountability:** System reliability, queue throughput, provider-limit adherence, hosting infrastructure, environments, and fault resilience.
* **Also owns (from 2 December 2026):** dynamic templating (Section 3.4, taken over from Eyitayo Obembe).
* **Owned Directories & Files:**
  - `apps/api/src/config/*` (`env.ts`, `constants.ts`)
  - `apps/api/src/services/queue/*` (`qstash-client.ts`, `publisher.ts`, `chunk-lease.ts`, `watchdog-service.ts`)
  - `apps/api/src/services/email/*` (`resend-client.ts`, `batch-adapter.ts`, `mock-adapter.ts`)
  - `apps/api/src/api/routes/internal/*` (`send-chunk.ts`, `chunk-failed.ts`, `watchdog.ts`)
  - `apps/api/tests/spikes/phase1-qstash-spike.ts`
  - `apps/api/tests/fault-injection/*`
  - Root monorepo configuration: `compose.yaml` (local dev stack), root `package.json`, environment deployment setup.
* **Core Deliverables:**
  1. **Phase 1 Spike:** Validate QStash signed deliveries, flow control (`rate=2,period=1s,parallelism=3`), Resend batch endpoint (100 emails/request), idempotency key replay, bisect logic, and p95 latency under 15s.
  2. **QStash Publisher:** Batch-publish chunk IDs with deterministic deduplication keys (`chunk_{chunkId}_e{epoch}`), failure callbacks, and retry delays.
  3. **`send-chunk` Handler:** Implement the 10-step idempotent handler contract: verify signature, campaign state gate, conditional lease claim, frozen `send_set` reuse, batch send, atomic database commit, and 489/429/503 status code mapping.
  4. **Resend Batch Adapter:** Resend SDK wrapper supporting `POST /emails/batch` with stable `Idempotency-Key: ecx/{campaignId}/chunk-{chunkId}`, atomic failure bisection, and local mock mode.
  5. **Watchdog & Kill Switch:** Self-rescheduling delayed watchdog for active campaigns, hourly safety-net schedule, and `resend-global` key pausing.

---

### 3.2 Mary Adelaja — Backend Data & Ingestion Lead
* **Role Accountability:** Database schema integrity, streaming upload ingestion, email sanitization, recipient deduplication, and suppression logic.
* **Owned Directories & Files:**
  - `apps/api/src/db/*` (`schema.ts`, `client.ts`, `migrations/*`)
  - `apps/api/src/services/ingestion/*` (`streaming-parser.ts`, `sanitization.ts`, `deduplication.ts`, `suppression-guard.ts`, `chunk-planner.ts`)
  - `apps/api/src/types/ingestion.ts`
  - `apps/api/tests/unit/ingestion/*`
* **Core Deliverables:**
  1. **Drizzle ORM Schema (10 Tables):**
     - Complete definition of the 10 production tables: `users`, `tracks`, `templates`, `template_versions`, `campaigns`, `uploads`, `campaign_recipients`, `dispatch_chunks`, `suppression_list`, `webhook_events`.
     - Complete enumerated types: `user_role`, `campaign_status`, `recipient_status`, `chunk_status`, `template_status`, `upload_status`, `suppression_reason`.
     - Indexes, constraints, and pooled PostgreSQL connection driver configuration.
  2. **Streaming Parser:** Memory-safe CSV and XLSX streaming reader enforcing the 4 MB upload limit (legacy `.xls` deferred, see PRD v2 Section 11 follow-ups).
  3. **Strict Validation & Sanitization:** Lowercase/trim emails, strict RFC address validation to prevent atomic Resend batch rejection (where 1 malformed email fails 100 recipients).
  4. **Deduplication & Suppression:** Intra-file dedup at upload time, suppression checking at upload time, and **send-time suppression recheck** inside the chunk lease claim.
  5. **Transactional Chunk Planner:** Transactional query splitting planned, valid recipients into chunks of up to 100 rows with sequential ordering.
  6. **Ingestion Audit Object:** JSON audit payload stored in `uploads.row_issues` capped at 500 rows.

---

### 3.3 Ismail Olaiwon — Tooling & API Specialist
* **Role Accountability:** Public REST control plane, route lifecycle, authentication & RBAC, webhook receivers, and unsubscribe mechanisms.
* **Owned Directories & Files:**
  - `apps/api/src/api/middlewares/*` (`auth.ts`, `qstash-verify.ts`, `svix-verify.ts`, `error-handler.ts`, `rate-limiter.ts`)
  - `apps/api/src/api/routes/v1/*` (`auth.ts`, `campaigns.ts`, `dispatch.ts`, `ingestion.ts`, `suppression.ts`, `unsubscribe.ts`, `webhooks.ts`)
  - `apps/api/src/services/webhooks/*` (`event-ledger.ts`, `state-machine.ts`)
  - `apps/api/tests/integration/*`
* **Core Deliverables:**
  1. **Control Endpoints:**
     - `POST /api/v1/campaigns/:id/dispatch` — Pre-flight validation, chunk planning trigger, QStash batch publish trigger (returns 202 Accepted with chunk count and ETA).
     - `POST /api/v1/campaigns/:id/test-send` — Single test email dispatch.
     - `POST /api/v1/campaigns/:id/pause` / `resume` / `cancel` — Authoritative campaign state gates.
     - `POST /api/v1/campaigns/:id/retry-failed` — Re-publish failed chunks with new epoch.
  2. **Cryptographic Middlewares:**
     - `qstash-verify.ts`: Raw body signature verification with current and next QStash signing keys for `/internal/jobs/*`.
     - `svix-verify.ts`: Svix header verification for Resend webhook ingestion.
     - `auth.ts`: Bearer token verification and track-scope RBAC (`ADMIN`, `CHAIRPERSON`, `TRACK_LEAD`).
  3. **Webhook Receiver:** Single indexed write to `webhook_events`, idempotent by `svix_id`, executing forward-only transitions (`SENT` < `DELIVERED`, `BOUNCED`/`COMPLAINED` terminal), and auto-inserting hard bounces into `suppression_list`.
  4. **Suppression & Unsubscribe:** Suppression CRUD endpoints and public one-click unsubscribe endpoint with signed token validation.

---

### 3.4 Divine Valentine Owai — Dynamic Email Templating
* **Ownership:** Taken over from Eyitayo Obembe on 2 December 2026. Eyitayo built the engine, master layout, catalog and `renderChunk` (PR #8); Divine owns maintenance and the remaining work, starting with the template CRUD and live preview endpoint.
* **Role Accountability:** Template compilation performance, layout rendering, visual brand compliance, and the template catalog. DNS deliverability governance stays with the Product Owner (Section 3.6).
* **Owned Directories & Files:**
  - `apps/api/src/services/templates/*` (`compiler.ts`, `renderer.ts`, `helpers.ts`, `master-layout.ts`, `plaintext.ts`)
  - `apps/api/src/services/templates/catalog/*` (all pre-built standard templates)
  - `apps/api/src/api/routes/v1/templates.ts` (template CRUD and live preview endpoint)
  - `apps/api/tests/unit/templates/*`
* **Core Deliverables:**
  1. **Handlebars Engine & Helpers:** Fast string interpolation with strict XSS escaping and custom helpers (`formatDate`, `capitalize`, `ifEquals`, `default`).
  2. **MJML Pre-compilation Pipeline:** Compile MJML to HTML **once at template creation or update time**, storing the output in `template_versions.compiled_html`. The chunk dispatch hot path only runs Handlebars interpolation, keeping p95 duration < 15s.
  3. **Master ECX Responsive Layout:** Branded email shell with official ECX logo, track accent color injection, and RFC-compliant footer containing `{{unsubscribe_url}}` and `List-Unsubscribe` headers.
  4. **Deterministic `renderChunk` Function:** Pure, unit-tested batch rendering function taking `(templateVersion, recipients[])` and outputting an array of Resend-ready payload objects.
  5. **Core Template Catalog:**
     - `application-receipt`
     - `interview-invitation`
     - `admission-offer`
     - `rejection-encouragement`
     - `general-announcement`
  6. **Template CRUD & Live Preview API:** `routes/v1/templates.ts`. Save compiles through `compileTemplate` and rejects unsafe constructs; preview renders through `renderPreview`.

---

### 3.5 Kenzy — Frontend & UI
* **Ownership:** Kenzy joined on 2 December 2026, brought in by Eyitayo Obembe, and owns the frontend. It was previously assigned to Adekanye Olumide & Team (Web Collaboration).
* **Role Accountability:** Chairperson user experience, design system implementation (shadcn/ui + Tailwind CSS), telemetry polling, and campaign action controls.
* **Owned Directories & Files:**
  - `apps/web/src/*` (Entire web application)
  - `apps/web/src/components/ui/*` (shadcn primitive components)
  - `apps/web/src/components/ingestion/*` (File dropzone, column mapper, audit modal)
  - `apps/web/src/components/templates/*` (Template picker, live preview frame)
  - `apps/web/src/components/dispatch/*` (Test-send modal, dispatch confirmation dialog)
  - `apps/web/src/components/monitor/*` (Telemetry dashboard, stats cards, attention card)
  - `apps/web/src/components/suppression/*` (Suppression list table & modal)
  - `apps/web/src/hooks/*` (`use-campaign-telemetry.ts`, `use-auth.ts`)
* **Core Deliverables:**
  1. **Flow 1: Ingestion Wizard:** Drag-and-drop file upload with 4 MB file size warning, column mapping interface, and audit dialog displaying rejected rows (capped at 500 rows with "and N more" indicator).
  2. **Flow 2: Template Selection & Preview:** Template catalog browser with sandboxed iframe preview rendering sample merge variables in real time.
  3. **Flow 3: Test Send & Pre-Flight:** Modal to fire a single live test email and view pre-flight checklist verification before dispatching.
  4. **Flow 4: Live Campaign Monitor:**
     - Short-interval telemetry polling (TanStack Query, 3-second interval, stopping on terminal campaign status).
     - Metric cards: Total Recipients, Delivered (green), Bounced/Suppressed (red/yellow), Progress bar.
     - "Needs Attention" card showing failed recipients, `FAILED` / `NEEDS_REVIEW` chunks, and a "Retry failed chunks" button.
     - Controls: Pause ("Finishing in-flight batch..."), Resume, and Cancel.
     - Badges: `HELD`, `PAUSED_ERROR`, `NEEDS_REVIEW`, `COMPLETED_WITH_ERRORS`, `SUPPRESSED`.
  5. **Dispatch Confirmation Dialog:** Explicit modal showing total recipients, chunk count, and estimated time to completion before publishing.

---

### 3.6 Eyitayo Obembe — Product Owner
* **Role Accountability:** Product direction, prioritisation, and acceptance. From 2 December 2026, Eyitayo steps back from day-to-day building to oversee the wider ECX 7.0 work; templating moved to Divine (Section 3.4).
* **Core Deliverables:**
  1. **Product Decisions:** Answer scope and behaviour questions raised during a sprint.
  2. **Sprint Acceptance:** Accept each sprint's outcome, starting with the first end-to-end send in Sprint 2.
  3. **Deliverability & Governance:** DNS authentication on GO54 (SPF, DKIM, DMARC `v=DMARC1; p=none`) to satisfy the production release gate. Start early: propagation and verification take days.

---

## 4. Cross-Workstream Interfaces & Contracts

To enable parallel development without blocking, team members must adhere to these exact interface contracts:

### Contract 1: Mary (Data) $\rightarrow$ Divine (Queue / Worker)
* **Chunk Planning Output (`dispatch_chunks`):**
  Mary's chunk planner creates `dispatch_chunks` rows with `recipient_ids: uuid[]` (1 to 100 IDs) ordered stably by `campaign_recipients.position`.
* **Send-Time Suppression Recheck:**
  Divine's `send-chunk` handler calls Mary's `freezeSendSet(chunkId)` function during the first lease claim, which filters out any recipient who entered `suppression_list` between upload and dispatch.

### Contract 2: Templates $\rightarrow$ Queue / Worker (both Divine since December 2026; originally Eyitayo $\rightarrow$ Divine)
* **Batch Render Function:**
  ```typescript
  export function renderChunk(
    templateVersion: TemplateVersion,
    recipients: RecipientData[]
  ): ResendBatchEmailItem[]
  ```
  - Input: Precompiled HTML template and array of recipient records with merge variables.
  - Output: Array of ready-to-send Resend email objects with subjects, HTML bodies, plaintext fallbacks, and headers (`List-Unsubscribe`).
  - Constraint: Pure and synchronous; Handlebars only; no external network or MJML calls during dispatch.

### Contract 3: Ismail (API) $\rightarrow$ Divine (Queue / Worker)
* **Dispatch Handoff:**
  Ismail's `POST /api/v1/campaigns/:id/dispatch` endpoint invokes Mary's chunk planner inside a transaction, then calls Divine's `publisher.publishCampaignChunks(campaignId, chunks)`.
* **Internal Job Signature Verification:**
  Ismail provides the `qstashVerifyMiddleware` that guards Divine's `/internal/jobs/*` routes.

### Contract 4: Kenzy (Frontend) $\rightarrow$ Ismail & Mary (API & Data)
* **Ingestion Audit Response:**
  The API returns the audit object structured as:
  ```json
  {
    "uploadId": "uuid",
    "rowsTotal": 1250,
    "rowsValid": 1240,
    "rowsInvalid": 5,
    "rowsDuplicate": 3,
    "rowsSuppressed": 2,
    "rowIssues": [
      { "row": 14, "type": "INVALID_EMAIL", "rawValue": "bad@com", "detail": "Missing TLD" }
    ],
    "rowIssuesTruncated": false
  }
  ```
* **Changing a Draft's Recipients:**
  Both routes need `upload:create` (track-scoped) and a `DRAFT` campaign.
  - **Upload:** `POST /api/v1/campaigns/:id/recipients/upload?mode=append|replace` returns `201` with the audit object above. `append` is the default. `replace` swaps the whole list for the file's. Any other mode or query parameter is a `400`.
  - **Remove one:** `DELETE /api/v1/campaigns/:id/recipients/:recipientId` returns `204` with no body.
  - **Errors:** check `error.details.reason` where there is one.

    | Status | `reason` | Meaning |
    | :--- | :--- | :--- |
    | `404` | none | The campaign or recipient does not exist, or the recipient belongs to another campaign. |
    | `409` | `CAMPAIGN_NOT_DRAFT` | The campaign is no longer a `DRAFT`. |
    | `400` | `REPLACE_EMPTY` | The replacement file has no valid recipients. The existing list is kept, and the response has no row report. |
* **Campaign Telemetry Polling Schema:**
  `GET /api/v1/campaigns/:id` returns the campaign with live counters, computed in Postgres from recipient and chunk statuses on every read. The response is sent with `Cache-Control: no-store`, and the monitor polls it while a campaign is sending. Timestamps are ISO 8601 strings.
  ```json
  {
    "campaign": {
      "id": "uuid",
      "name": "Interview invitations, Batch A",
      "status": "SENDING",
      "trackId": "uuid",
      "templateVersionId": "uuid",
      "totalRecipients": 1240,
      "createdBy": { "id": "uuid", "fullName": "Ada Admin" },
      "createdAt": "2026-12-09T10:00:00.000Z",
      "updatedAt": "2026-12-09T10:05:00.000Z",
      "dispatchedAt": "2026-12-09T10:05:00.000Z",
      "epoch": 1,
      "fromName": "ECX Interviews",
      "fromEmail": "interviews@ecx.com.ng",
      "replyToEmail": null,
      "lastError": null,
      "testSentAt": "2026-12-09T10:02:00.000Z",
      "testTemplateVersionId": "uuid",
      "counters": {
        "totalRecipients": 1240,
        "pending": 340,
        "sent": 889,
        "delivered": 480,
        "bounced": 8,
        "complained": 1,
        "suppressed": 2,
        "failed": 9,
        "cancelled": 0
      },
      "chunks": {
        "total": 13,
        "byStatus": {
          "PLANNED": 0, "QUEUED": 3, "SENDING": 1, "RETRY": 0, "HELD": 0,
          "SENT": 9, "FAILED": 0, "CANCELLED": 0, "NEEDS_REVIEW": 0
        }
      }
    }
  }
  ```
  - **`fromName`, `fromEmail` and `replyToEmail`** are the campaign's own values as stored. `null` means the default applies: `DEFAULT_SENDER_NAME`, `DEFAULT_SENDER_EMAIL`, and the track's default reply-to if it has one. They are set on create and cannot be changed with `PATCH`.
  - **`lastError`** is why the campaign entered `PAUSED_ERROR`. Resume clears it; cancel keeps it.
  - **`counters.sent`** counts every recipient the provider accepted: `SENT + DELIVERED + BOUNCED + COMPLAINED`. It never falls as delivery webhooks arrive, so the progress bar never moves backwards. `delivered`, `bounced` and `complained` are subsets of it.
  - **Every other counter** counts the recipients in exactly one status. `pending + SENT-only + delivered + bounced + complained + suppressed + failed + cancelled = counters.totalRecipients`.
  - **`campaign.totalRecipients`** is the stored total set at upload time. **`counters.totalRecipients`** is the live row count. The two match unless rows are added or removed after upload.
  - **`chunks.byStatus`** always lists all nine chunk statuses, with zero for any status that has no chunks.
  - **Needs attention view:** `GET /api/v1/campaigns/:id/recipients?status=FAILED` (or `BOUNCED`, `SUPPRESSED`, …) returns `{ "items": [...], "nextCursor": "..." | null }` in file order. Pass `nextCursor` back as `?cursor=` to get the next page.
* **Dispatch Preview (confirmation dialog):**
  `GET /api/v1/campaigns/:id/dispatch-preview` says what `POST /dispatch` would do right now, without doing it. Same permission as dispatch (`campaign:dispatch`, track-scoped), sent with `Cache-Control: no-store`. It reads only, so a dispatch can still be refused if something changes in between.
  ```json
  {
    "campaignId": "uuid",
    "status": "DRAFT",
    "retryDispatch": false,
    "pendingRecipients": 1250,
    "suppressedCount": 4,
    "sendableRecipients": 1246,
    "chunkSize": 100,
    "chunkCount": 13,
    "estimatedSeconds": 40,
    "testSentAt": "2026-12-15T10:00:00.000Z",
    "blockers": [
      {
        "code": "TEST_SEND_REQUIRED",
        "message": "Send a test email of the current template version before dispatching.",
        "details": { "templateVersionId": "uuid" }
      }
    ]
  }
  ```
  - **`blockers`** is empty when dispatch would go ahead, and otherwise lists every reason it would be refused, in the order dispatch checks them. `code`, `message` and `details` are exactly what `POST /dispatch` returns in a 409 (`error.message`, and `error.details.reason` = `code`), so one handler covers both: `INVALID_STATUS`, `ALREADY_DISPATCHED`, `RELEASE_GATE`, `SENDER_DOMAIN_NOT_ALLOWED`, `TEST_SEND_REQUIRED`, `NO_RECIPIENTS`, `NO_SENDABLE_RECIPIENTS`.
  - **`suppressedCount`** counts pending recipients on the active suppression list; dispatch drops them when it plans chunks. **`chunkCount`** and **`estimatedSeconds`** cover the remaining `sendableRecipients`.
  - **`retryDispatch`** is `true` for a `SENDING` campaign whose publish failed part-way. `POST /dispatch` then republishes the leftover chunks ("Retry dispatch") instead of refusing, so `blockers` is empty.
* **Track Picker:**
  `GET /api/v1/tracks` lists the active tracks the user can put a campaign on, sorted by name: `{ "items": [{ "id": "uuid", "name": "Software Engineering", "slug": "software-engineering", "brandPrimaryColor": "#1A73E8" }] }`. ADMIN and CHAIRPERSON get every active track; a TRACK_LEAD gets only their assigned tracks (an empty list if they have none). It takes no query parameters. ADMIN and CHAIRPERSON may also leave `trackId` out of `POST /campaigns` to create an untracked campaign, so their picker should offer a "No track" option.

---

## 5. Implementation Roadmap & Milestones

| Phase | Milestone | Primary Owners | Key Dependencies |
| :--- | :--- | :--- | :--- |
| **Phase 1: Foundation & Scaffold** | Monorepo setup, pooled Postgres Drizzle schema (10 tables), Handlebars/MJML engine, QStash/Resend batch spike | Divine, Mary, Eyitayo | Go/No-Go decision on QStash batch spike |
| **Phase 2: Core Pipeline & UI** | CSV/XLSX streaming parser, QStash publisher, `send-chunk` handler, Campaign CRUD/Dispatch API, shadcn/ui wizard | All team members | Phase 1 schema & spike approval |
| **Phase 3: Deliverability & Controls** | Resend Svix webhook receiver, auto-suppression, Pause/Resume/Cancel state machine, polled UI telemetry | Ismail, Mary, Divine | Phase 2 core pipeline operational |
| **Phase 4: Verification & Pilot** | Single test-send verification, fault-injection suite, 500-recipient simulated load test, GO54 DNS auth | All team members | Working end-to-end integration |

---

## 6. Document Sign-Off

| Name | Role | Workstream Area | Approval Status |
| :--- | :--- | :--- | :--- |
| **Eyitayo Obembe** | Dev Team Lead & PO | Product Ownership & DNS Deliverability | Pending Review |
| **Divine Valentine Owai** | Project Lead | Distributed Systems & Queue Architecture, Dynamic Templating | Pending Review |
| **Mary Adelaja** | Ingestion Lead | Database Schema & Data Processing | Pending Review |
| **Ismail Olaiwon** | Tooling Specialist | REST Control Plane & Webhooks | Pending Review |
| **Kenzy** | Frontend Lead | UI Dashboard & Telemetry Monitor | Pending Review |
