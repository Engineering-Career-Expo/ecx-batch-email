# ECX 7.0 Batch Email Service

**Engineering Career Expo (ECX 7.0) — Flagship Batch Email & Transactional Dispatch Platform**

This service is the official high-throughput, queue-driven transactional email platform for ECX 7.0, replacing legacy manual mail merges and unstable Gmail API scripts.

See the formal requirements in [ECX-Batch-Email-PRD.md](./ECX-Batch-Email-PRD.md).

---

## 👥 Core Project Team & Ownership

* **Project Lead & Distributed Systems:** Divine Valentine Owai (`@divine`)
  * Queue architecture (BullMQ), rate throttling, retry backoff, dead-letter queue (DLQ), and Resend transport adapter.
  * From 2 December 2026, also Dynamic Email Templating (taken over from Eyitayo Obembe).
* **Backend Data & Ingestion Lead:** Mary Adelaja (`@mary`)
  * PostgreSQL schemas (Drizzle ORM), streaming CSV/XLSX parser, email deduplication, and suppression list filtering.
* **Tooling & API Specialist:** Ismail Olaiwon (`@ismail`)
  * REST API lifecycle (`/api/v1/campaigns`, `/api/v1/dispatch`, `/api/v1/suppression`), test send endpoints, and Resend webhook receiver with Svix cryptographic signature verification.
* **Dynamic Email Templating:** Divine Valentine Owai (`@divine`), from 2 December 2026
  * Handlebars/MJML compilation engine, universal ECX 7.0 responsive layout, pre-built template catalog, and plain-text fallback generation. Built by Eyitayo Obembe (PR #8).
* **Frontend Lead:** Kenzy, from 2 December 2026
  * React + shadcn/ui dashboard in `apps/web`: upload wizard, template preview, test-send and dispatch, live campaign monitor.
* **Product Owner / Dev Lead:** Eyitayo Obembe (`@eyitayo`)
  * Product decisions, sprint acceptance, and GO54 DNS authentication (SPF, DKIM, DMARC).

---

## 🛠️ Stack

* **Runtime:** Node.js (v22+) & TypeScript
* **HTTP Framework:** Express / Fastify
* **Queue Engine:** Redis + BullMQ
* **Database & ORM:** PostgreSQL + Drizzle ORM
* **Transactional ESP:** Resend API
* **Template Engine:** Handlebars + HTML-to-Text
* **Webhook Security:** Svix Header Verification

---

## 🚀 Getting Started

### 1. Prerequisites
* Node.js >= 22.0.0
* Docker & Docker Compose (for local PostgreSQL & Redis)

### 2. Start Supporting Infrastructure
```bash
docker compose up -d
```
This spins up PostgreSQL on port `5432` and Redis on port `6379`.

### 3. Configure Environment Variables
```bash
cp .env.example .env
```
Ensure your `RESEND_API_KEY` and database credentials are set.

### 4. Install Dependencies
```bash
npm install
```

### 5. Run Database Migrations
```bash
npm run db:generate
npm run db:migrate
```

### 6. Start the Service
```bash
# Starts API server and BullMQ background worker in dev mode with hot reload
npm run dev
```

---

## 📁 Repository Layout

```
ecx-batch-email/
├── ECX-Batch-Email-PRD.md      # Official PRD
├── compose.yaml                # Local Redis & PostgreSQL services
├── package.json
├── tsconfig.json
└── src/
    ├── config/                 # Environment & Redis connection config
    ├── db/                     # Drizzle schemas, migrations & client
    ├── services/
    │   ├── ingestion/          # CSV/XLSX parsing, deduplication & suppression
    │   ├── queue/              # BullMQ queue, rate-limited worker & Resend adapter
    │   └── templates/          # Handlebars compiler, layouts & email catalog
    ├── api/
    │   ├── middlewares/        # Auth & error handling
    │   ├── routes/             # Campaign, Dispatch, Webhook, and Health routes
    │   └── server.ts           # Express HTTP application
    └── index.ts                # Application & Worker bootstrap
```
