# ECX 7.0 Batch Email Service

The batch email platform for the Engineering Career Expo (ECX 7.0). Organisers upload a recipient list, pick a template, send themselves a test, and dispatch. The system then sends in rate-limited chunks through Resend and shows delivery, bounces and complaints on a live dashboard.

It replaces manual mail merges and Gmail API scripts with a queue that survives retries without sending anyone the same email twice.

- **Requirements:** [docs/ECX-Batch-Email-PRD-v2.md](docs/ECX-Batch-Email-PRD-v2.md) (current). [v1](docs/ECX-Batch-Email-PRD.md) is kept for history.
- **Who owns what:** [docs/PROJECT_STRUCTURE_AND_OWNERSHIP.md](docs/PROJECT_STRUCTURE_AND_OWNERSHIP.md)

---

## How it works

```mermaid
flowchart LR
    W[Dashboard<br/>apps/web] -->|/api/v1| A[API<br/>apps/api]
    A --> DB[(PostgreSQL)]
    A -->|publish chunks| Q[Upstash QStash]
    Q -->|signed calls<br/>/internal/jobs/*| A
    A -->|batch send| R[Resend]
    R -->|delivery webhooks| A
```

1. **Upload.** A CSV or XLSX file (max 4 MB) is streamed, validated, deduplicated and checked against the suppression list. Drafts can add to their list, replace it, or remove single recipients.
2. **Test send.** The campaign's sender sends one rendered email to the organiser.
3. **Dispatch.** The release gate checks the sender domain and DNS status. Then the campaign is split into chunks of 100 and each chunk is published to QStash. Flow control holds sending to 2 chunks a second, with at most 3 in flight.
4. **Send.** QStash calls `send-chunk`. It claims a lease on the chunk, freezes the recipients and rendered content on the first attempt, sends one Resend batch with an idempotency key, and records the result. Retries reuse the frozen content, so they never send different emails.
5. **Feedback.** Resend webhooks (verified with Svix) mark recipients delivered, bounced or complained. Hard bounces and complaints are added to the suppression list automatically.
6. **Finish.** A watchdog job settles the campaign when every chunk is done. A `chunk-failed` callback handles chunks QStash gave up on, and an hourly sweep catches anything the watchdog missed.

The full send path, state machine and error table are in [docs/DISPATCH_FLOW.md](docs/DISPATCH_FLOW.md). The tables are in [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md).

---

## Stack

| Part | Technology |
|---|---|
| API | Node.js 22, TypeScript, Express |
| Database | PostgreSQL with Drizzle ORM (`postgres.js` driver) |
| Queue and scheduling | Upstash QStash (flow control, retries, callbacks, schedules) |
| Rate limiting | Upstash Redis (in-memory fallback for local development) |
| Email | Resend batch API, Svix-signed webhooks |
| Templates | MJML and Handlebars, with plain-text fallbacks |
| Dashboard | React, Vite, TanStack Query, Tailwind CSS, shadcn/ui |
| Tests | Vitest and Supertest (API), Playwright (dashboard) |
| Hosting | Vercel: static dashboard and one serverless function for the API |

---

## Repository layout

```
ecx-batch-email/
├── api/index.js              # Vercel entry: wraps the compiled API as one function
├── vercel.json               # Build, rewrites and function settings for Vercel
├── compose.yaml              # Local PostgreSQL only (host port 5433)
├── docs/                     # PRD, dispatch flow, schema, ownership
└── apps/
    ├── api/                  # Express API and queue handlers
    │   ├── src/
    │   │   ├── api/          # App factory, routes (v1, webhooks, internal jobs), middleware
    │   │   ├── config/       # Environment validation and constants
    │   │   ├── db/           # Drizzle schema, client and migrations
    │   │   ├── services/     # Campaigns, ingestion, queue, email, templates, suppression, auth
    │   │   └── index.ts      # Local server (the only place that calls listen)
    │   ├── scripts/          # Operational commands (see below)
    │   └── tests/            # unit/, integration/, spikes/
    └── web/                  # React dashboard
        ├── src/              # Pages, components, hooks, API client
        └── e2e/              # Playwright browser tests with a mocked API
```

---

## Getting started

### Prerequisites

- Node.js 22 or later, and npm
- Docker, for the local database

### 1. Install

Install from the repo root. It's an npm workspace, so one install covers both apps.

```bash
npm ci
```

### 2. Start the database

```bash
docker compose up -d
```

This starts PostgreSQL on **port 5433**, not 5432, so it doesn't clash with a PostgreSQL already installed on your machine.

### 3. Configure the API

```bash
cp apps/api/.env.example apps/api/.env
```

The defaults work for local development, with two notes:

- **Email:** `EMAIL_PROVIDER=mock` sends nothing. Switch it to `resend` with a real `RESEND_API_KEY` only when you mean to send.
- **QStash:** run the QStash local development server (`npx @upstash/qstash-cli dev`, or the standalone binary from Upstash). Set `QSTASH_URL` to the address it prints, usually `http://127.0.0.1:8080`, and copy in the token and signing keys it prints. Then QStash can call your local API without a tunnel.

Every variable is explained in [apps/api/.env.example](apps/api/.env.example). The API checks its settings when it starts and tells you exactly which one is missing.

### 4. Prepare the database

```bash
npm --prefix apps/api run db:migrate       # create the tables
npm --prefix apps/api run templates:seed   # load the template catalog
npm --prefix apps/api run user:create -- --email you@ecx.com.ng --name "Your Name" --role ADMIN
```

`user:create` asks for the password at a hidden prompt. The API has no sign-up page, so this script is how every account is made. The roles are `ADMIN`, `CHAIRPERSON` and `TRACK_LEAD`. For a track lead, add `--tracks <uuid>,<uuid>`.

### 5. Run it

In two terminals:

```bash
npm run dev:api    # API on http://localhost:4000
npm run dev:web    # dashboard on http://localhost:5173
```

Open http://localhost:5173 and log in. In development, Vite forwards `/api` to the API on port 4000.

To see delivery webhooks locally, put a tunnel in front of port 4000, for example `cloudflared tunnel --url http://localhost:4000`. Then point a Resend webhook at `<tunnel>/api/v1/webhooks/resend`.

---

## Tests

| What | Command | Needs |
|---|---|---|
| API unit and integration tests | `npm --prefix apps/api test` | the local test database (below) |
| API type-check, including tests | `npm --prefix apps/api run typecheck:tests` | nothing |
| Dashboard type-check and build | `npm --prefix apps/web run build` | nothing |
| Dashboard browser tests | `npm --prefix apps/web run test:e2e` | Chromium: `npx playwright install chromium`, first time only |

**API test database.** The tests always use `apps/api/tests/.env.test`, never your own `.env`. That file points at a separate `ecx_batch_email_test` database on port 5433. Create and migrate it once:

```bash
docker compose exec postgres createdb -U ecx_user ecx_batch_email_test
DATABASE_URL=postgresql://ecx_user:ecx_password@localhost:5433/ecx_batch_email_test npm --prefix apps/api run db:migrate
```

If the database isn't reachable, suites that need it are skipped with a warning on your machine. In CI they fail instead.

**Browser tests** run the real dashboard against a mocked API, so they need no database or keys. See [apps/web/e2e/README.md](apps/web/e2e/README.md) for writing them.

### CI

Every pull request into `development` or `main`, and every push to them, runs three jobs:

- **API:** type-check, Drizzle migration consistency check, migrations against a fresh Postgres, then all tests.
- **Web:** type-check and build.
- **Web browser tests:** Playwright in Chromium. Traces of failed tests are uploaded as an artifact.

---

## Scripts

All of these run from the repo root with `npm --prefix apps/api run <script>`. They read `apps/api/.env`. To aim one at another environment, set the variable in your shell for that command, for example `DATABASE_URL=... npm --prefix apps/api run templates:seed`. Values set in the shell win over the file.

| Script | What it does |
|---|---|
| `dev` / `build` / `start` | Run with hot reload / compile to `dist` / run the compiled server |
| `db:generate` / `db:migrate` | Generate a migration from the schema / apply migrations |
| `templates:seed` | Load the catalog templates as published version 1. Safe to run again. |
| `user:create` | Create a dashboard user (see above) |
| `preview:templates` | Render every template to HTML and text in `apps/api/tmp/template-previews/`. Needs no database. |
| `queue:schedules` | Create or update the hourly watchdog sweep schedule in QStash. Safe to run again. |
| `queue:kill-switch -- status\|pause\|resume` | Emergency stop for all sending. Pauses QStash flow control, so queued chunks wait and nothing is lost. |
| `smoke` | Check a running server over a real socket |

---

## API overview

All routes below are under `/api/v1` and need a bearer token from `/auth/login`, except where noted.

| Area | Routes |
|---|---|
| Auth | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout` |
| Campaigns | `GET /campaigns`, `POST /campaigns`, `GET` / `PATCH` / `DELETE /campaigns/:id` |
| Recipients | `GET /campaigns/:id/recipients`, `POST /campaigns/:id/recipients/upload` (`?mode=append` or `replace`), `DELETE /campaigns/:id/recipients/:recipientId` |
| Sending | `POST /campaigns/:id/test-send`, `GET /campaigns/:id/dispatch-preview`, `POST /campaigns/:id/dispatch` |
| Control | `POST /campaigns/:id/pause`, `/resume`, `/cancel`, `/retry-failed` |
| Suppression | `GET /suppression`, `POST /suppression`, `DELETE /suppression/:id` |
| Templates and tracks | `GET /templates`, `GET /templates/:id`, `POST /templates/:id/preview`, `GET /tracks` |
| Unsubscribe (no login, signed link) | `GET /unsubscribe`, `POST /unsubscribe` (one-click) |
| Resend webhooks (no login, Svix-signed) | `POST /webhooks/resend` |

QStash calls `/internal/jobs/send-chunk`, `/chunk-failed`, `/watchdog` and `/watchdog-sweep`. Every call is signature-checked against the full URL, which is built from `APP_BASE_URL`. `GET /health` reports whether the API is up.

---

## Deploying

The dashboard and the API deploy as one Vercel project from `main`, on one domain:

- `npm run build` compiles the API and builds the dashboard.
- `apps/web/dist` is served as static files.
- `/api/*`, `/internal/*` and `/health` go to the function in `api/index.js`, which has a 60-second limit to match QStash's timeout.

**Production settings:**

- **Environment checks.** With `NODE_ENV=production`, the API refuses to start unless:
  - `EMAIL_PROVIDER` is `resend`
  - `APP_BASE_URL` is a public `https://` URL
  - the Upstash Redis variables are set
  - `ALLOWED_SENDER_DOMAINS` is set
- **Database URL.** `DATABASE_URL` should use the provider's transaction pooler. Run migrations through a direct or session-mode connection.
- **After the first deploy,** run `queue:schedules` against production and point a Resend webhook at `https://<domain>/api/v1/webhooks/resend`.
- **DNS gate.** Production refuses to send until `DNS_RELEASE_GATE_PASSED=true`. Set it only once SPF, DKIM and DMARC are verified for the sending domain.

---

## Team

| Area | Owner |
|---|---|
| Project lead, queue and delivery, templates | Divine Valentine Owai |
| Database schema and ingestion | Mary Adelaja |
| REST API, test send and webhooks | Ismail Olaiwon |
| Dashboard (`apps/web`) | Kenzy |
| Product owner and DNS authentication | Eyitayo Obembe |

Schema changes go through Mary. Branch from `development`, open pull requests into `development`, and keep CI green. `main` is synced from `development` with a merge commit.

---

## Security

- Never commit `.env` files or real keys. `.env` and `.env.*` are git-ignored, and `.env.example` must only ever hold placeholders.
- If a secret is ever committed, rotate it straight away. Deleting it in a later commit doesn't remove it from the history.
