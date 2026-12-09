# PaySplit API

The backend for PaySplit: it takes a user's incoming salary and splits it into **wallets** (internal savings pots) and **beneficiaries** (other people's bank accounts) according to rules the user sets, automatically every pay cycle, keeping an exact record of every naira that moves.

- **Live API:** `https://paysplit-api-w2ue.onrender.com` (interactive docs at [`/docs`](https://paysplit-api-w2ue.onrender.com/docs), spec at [`/openapi.json`](https://paysplit-api-w2ue.onrender.com/openapi.json))
- **OpenAPI spec:** [`openapi.json`](openapi.json)
- **Postman collection:** [`postman/PaySplit.postman_collection.json`](postman/PaySplit.postman_collection.json)
- **curl walkthrough:** [`docs/API_EXAMPLES.md`](docs/API_EXAMPLES.md)
- **Tool choices and why:** [`docs/TOOLS.md`](docs/TOOLS.md)

> The free host sleeps when idle, so the first request after a quiet spell can take ~30 seconds.

---

## What it does

Using the brief's example: a user earns 600,000 and sets 10% to tithe, 100,000 to their mother, 50,000 to their brother, and 200,000 to savings.

```
Salary 600,000 arrives in the user's dedicated salary account (Flutterwave virtual account)
   │  provider webhook ─► stored once ─► ledger credit ─► one automatic split queued
   ▼
Priority 1  Tithe 10%        →  60,000   wallet (ledger move, instant)
Priority 2  Mum 100,000      → 100,000   bank transfer (held, then settled by Flutterwave)
Priority 3  Brother 50,000   →  50,000   bank transfer
Priority 4  Save 200,000     → 200,000   wallet
Remainder                    → 190,000   stays in the salary account
```

Each run produces a split record with a per-rule result, user-facing transactions, double-entry ledger entries, notifications and emails.

## Approach

### Architecture

```
src/
  core/          the engine: no HTTP, no provider SDKs
    allocation.ts   pure split algorithm (unit- and property-tested)
    ledger.ts       append-only double-entry ledger
    splits.ts       executes a plan atomically (ledger + transactions + queued payouts)
    transfers.ts    payout state machine, reconcile-before-retry
    salary.ts       virtual account provisioning, pay-in ingestion, admin test pay-ins
    kyc.ts          verification decisions, manual review
    scheduler.ts    pay-cycle automation, catch-up, reconciliation, notices
    jobs.ts         Postgres-backed durable job queue (outbox)
  ports/         interfaces: AuthProvider, KycProvider, PaymentProvider, EmailProvider
  adapters/      Supabase Auth, Flutterwave, Paystack (BVN KYC + backup name lookup), Resend
  routes/        Fastify routes; Zod schemas generate the OpenAPI spec
```

The core depends only on the **ports**. Each third party sits behind an adapter. This was tested for real: the payment provider was switched from Paystack to Flutterwave mid-build (Paystack's test account blocks virtual accounts and transfers) by adding one adapter. The engine only needed two small port additions: bank details on transfers, and the user's name when opening a virtual account. `PAYMENT_PROVIDER` picks the adapter, and the Paystack adapter is still there. Adding a non-Nigerian KYC provider works the same way. KYC already goes through a region router that picks the provider from the user's country.

### Money correctness

| Concern | How it is handled |
|---|---|
| No floats | All amounts are integer **kobo** (`BigInt` in code, `BIGINT` in Postgres). The API takes and returns `...Kobo` integers. |
| Nothing lost or created | **Double-entry ledger.** Every movement is a journal entry whose postings sum to zero. This is checked in code and by a deferred **database constraint trigger**. Balances are always *derived* from postings, never stored. |
| Auditable | Ledger tables are **append-only**: a DB trigger rejects any `UPDATE` or `DELETE`. Corrections (failed or reversed transfers) are new entries. |
| Rounding | Percentages are stored as basis points and **floored to the kobo**, so rounding can never over-allocate. The leftover fraction stays in the salary account. |
| Over-allocation | At runtime a rule is either fully funded or skipped. Total allocated can never exceed available funds (property-tested over 500 random rule sets). On activation, rules adding up to more than 100%, or more than the user's declared salary, are rejected. |
| Reconciliation | `GET /v1/admin/reconciliation` checks that the ledger nets to zero, payout clearing equals in-flight transfers, settled payouts equal successful transfers, and pay-ins match salary payments. Provider and ledger mismatches are recorded and listed there. |

**Ledger accounts.** `USER_SALARY` and `USER_WALLET` hold each user's funds. `SYS_PROVIDER_SETTLEMENT` holds money received at the payment provider. `SYS_PAYOUT_CLEARING` holds money waiting on a transfer. `SYS_PAYOUTS_SETTLED` records money that has left.

A beneficiary transfer runs in three steps:
1. **Hold:** move the amount from salary to clearing.
2. **Settle:** on success, move it from clearing to settled.
3. **Release:** on failure, move it from clearing back to salary.

So a failed transfer can never leave a wrong deduction.

### Split rules (what the engine does)

- Rules run in **ascending priority** (1 to 10). Ties go to the rule created first.
- **Fixed** rules request their exact amount. **Percentage** rules take a share of the **original confirmed salary**, so the base doesn't shrink after higher-priority rules run.
- A rule is **fully funded or skipped** ("Skipped - Insufficient Funds"), never part-paid. Later rules are still checked against whatever is left.
- The remainder stays in the salary account. **Run Now** splits only unallocated funds and shows a preview first (`GET /v1/splits/preview`).
- Split status:
  - `SUCCESSFUL`: everything succeeded.
  - `PARTIALLY_COMPLETED`: some rules succeeded, others were skipped or failed.
  - `FAILED`: nothing succeeded.
  - `PENDING`: waiting on bank confirmation.
- Each split stores a **snapshot** of every rule as it was when it ran, so history survives later edits and deletions.

### Idempotency and retries (never pay twice)

1. **Webhooks** are verified against the dashboard secret hash (Flutterwave's `verif-hash` header, or its HMAC-SHA256 `flutterwave-signature`) and stored under a unique event key before processing. Redeliveries are acknowledged and ignored.
2. **Salary payments** are unique by provider reference. A Postgres advisory lock means a webhook and a status check racing each other credit the money only once.
3. **Automatic splits** have the idempotency key `auto:<salaryPaymentId>` plus a partial unique index. One salary payment can only ever be split automatically once, whatever the number of webhook deliveries, retries or scheduler catch-ups.
4. **Run Now and wallet moves** require an `Idempotency-Key` header. The first response is stored and replayed for retries (`Idempotent-Replayed: true`). The user's salary ledger account is **row-locked** during a split, so concurrent runs queue up instead of double-spending.
5. **Transfers** reuse our reference as the provider's transfer reference, so the provider itself refuses duplicates. Before any retry, the worker **asks the provider whether the transfer already exists** and only resends if it never arrived. A timeout is `RETRYING`, never `FAILED`. Funds are released only once failure is confirmed.
6. **State transitions** are conditional updates (`WHERE status IN (...)`), so final states never regress. A late `transfer.failed` after `transfer.success` is ignored and logged as a reconciliation mismatch.

Each of these has an automated test (see `test/flow.test.ts`).

### Scheduling

There is no separate cron server. A **durable Postgres job queue** is claimed with `FOR UPDATE SKIP LOCKED`, so it's safe across instances. Jobs retry with exponential backoff.

The *pay cycle* is driven by **confirmed salary arrival**: when money lands, its split is queued in the same database transaction. The expected salary day is only for reminders and never triggers a split on its own (as the PRD requires).

The scheduler runs every minute in-process, plus a GitHub Actions heartbeat every 10 minutes that wakes the free-tier host. Each run does the following:
- re-queues jobs from crashed workers
- **catches up missed splits** (any salary payment that has no automatic split)
- reconciles stuck payouts with the payment provider
- confirms admin test pay-ins whose webhook never arrived
- retries salary-account provisioning
- sends calendar notices in the user's timezone: upcoming split, salary still awaited, monthly summary

Every task uses dedupe keys, so ticks that overlap or repeat are harmless.

### Security

- **Authentication:** Supabase Auth (email and password, email verification, password reset, refresh-token sessions). PaySplit never stores passwords. Access tokens are verified locally against the project JWKS.
- **Authorization:** every route checks access in the backend. Queries are always scoped to the signed-in user (users can't see each other's data, and this is tested). Admin routes need the `ADMIN` role.
- **Email verification** is required before profile setup. **KYC approval** is required before activating rules, running splits, receiving a salary account or moving money (tier 0 vs tier 1 limits). All of this is enforced on the server.
- **Personal data:**
  - Beneficiary account numbers are encrypted with **AES-256-GCM** and only shown masked.
  - BVN/NIN are never stored, only a keyed HMAC hash and a masked value.
  - Logs redact auth headers and signatures.
- **Validation:** every input is checked with Zod, which also generates the docs. CSV exports neutralise spreadsheet formulas.
- **Rate limiting** applies globally and is stricter on auth, KYC and money endpoints. Helmet sets security headers. CORS has an allowlist.
- **Audit log** records sign-ups and sign-ins, profile changes, KYC submissions and reviews, wallet, beneficiary and rule changes, money moves, admin views and pay-ins, and reconciliation mismatches.
- **Secrets** live only in environment variables, never in the repo.

### KYC (Nigeria, Paystack BVN validation)

`POST /v1/kyc/verifications` takes `idType: "BVN"`, the BVN and the user's own bank account. Paystack confirms that the BVN belongs to the holder of that account and that the names match the profile. `GET /v1/kyc` tells clients which provider is active and what it needs, so a different provider can be swapped in behind the `KycProvider` port without changing clients.

| Result | Status |
|---|---|
| Paystack confirms the BVN for this account and name | `APPROVED`, then the salary account is created |
| Paystack rejects the details, or doesn't confirm in time | `ACTION_REQUIRED`: the user checks the details and retries. An unconfirmed check is never approved |
| Name differs from the record, or the provider flags it | `PENDING_REVIEW`: an admin decides via `/admin/users/{id}/kyc-review` (approval is refused if a check failed) |
| Legal name changed after approval | `REVERIFICATION_REQUIRED` |

This check has no selfie, so liveness and face match are recorded as *not performed* (`null`), never as passed. The port and the decision logic already handle providers that do run them (a liveness failure means `ACTION_REQUIRED`, a face mismatch means `REJECTED`), and the test suite covers both.

Test mode: bank code `001`, account `0000000000`, any 11-digit BVN. Paystack limits how many customers one BVN can verify, so use a different BVN for each test user.

### Payments (Flutterwave test mode)

- **Salary account:** a Flutterwave **static virtual account**, created once KYC passes. Splits are funded only from this collection account, never by debiting the user's own bank.
- **Pay-in:** a `charge.completed` webhook (or the verify-by-reference fallback) credits the ledger and starts the split.
- **Admin test pay-in:** `POST /v1/admin/users/{id}/payins` charges Flutterwave's published test card, tagged with the user. It is confirmed by the **same** `charge.completed` event as a real salary, so it runs exactly the same code path. If the webhook never arrives, a check 15 seconds later confirms it by reference.
- **Beneficiaries:** the account name is checked through Flutterwave's resolve endpoint before saving. Flutterwave's sandbox name lookup is often down (HTTP 503), so the adapter falls back to Paystack's resolve endpoint when `PAYSTACK_SECRET_KEY` is set. Payouts go out as Flutterwave transfers. In test mode a reference suffix (`FLW_TEST_TRANSFER_SUFFIX`) tells the sandbox how to settle them.
- **Wallets** are internal ledger accounts. The money physically stays in the PaySplit provider balance, and wallet allocations and moves back to salary are instant ledger entries.

**Sandbox status at submission.** Verified live on the deployed API: salary account creation, test pay-ins, automatic and manual splits into wallets, history, receipts, statements and reconciliation (the ledger balanced). Waiting on providers:
- **Transfers:** Flutterwave answers `merchant is not enabled to make transfers` until support enables payouts on the test account. A refused transfer is handled as designed: it is marked failed, the held money is released back to the salary account and the user is notified.
- **KYC liveness:** Paystack's BVN validation doesn't include a selfie, so there is no liveness check (see KYC above). Without `PAYSTACK_SECRET_KEY` the server still starts and KYC returns `503 PROVIDER_UNAVAILABLE`.

---

## Run it locally

Requirements: Node 20+ and Docker (for Postgres).

```bash
git clone <this repo> && cd paysplit
npm install
docker run -d --name paysplit-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=paysplit -p 5433:5432 postgres:16-alpine
cp .env.example .env          # then fill in the sandbox keys (see below)
npx prisma migrate deploy
npm run dev                   # http://localhost:3000/docs
```

<!-- AUTO-GENERATED: from package.json scripts and src/config.ts / .env.example -->
### Commands

| Command | Description |
|---|---|
| `npm run dev` | Start the API with hot reload (reads `.env`) |
| `npm run build` | Generate the Prisma client and compile TypeScript to `dist/` |
| `npm start` | Apply database migrations, then start the compiled server |
| `npm test` | Run the test suite once (Vitest, real Postgres) |
| `npm run test:watch` | Run tests in watch mode |
| `npm run typecheck` | Type-check without emitting files |
| `npm run db:migrate` | Create and apply a new migration (development) |
| `npm run db:deploy` | Apply pending migrations |
| `npm run openapi` | Write `openapi.json` from the route schemas |
| `npm run make-admin -- <email>` | Grant the ADMIN role to an existing user |

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | Yes | Postgres connection (Supabase pooled URL in production) |
| `DIRECT_URL` | Yes | Direct Postgres connection, used by migrations |
| `DATA_ENCRYPTION_KEY` | Yes | 32+ chars. Encrypts account numbers and keys ID hashes. Must be the same everywhere the database is shared |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase Auth |
| `SUPABASE_JWT_SECRET` | No | Only for projects still signing tokens with the legacy HS256 secret |
| `PAYMENT_PROVIDER` | No | `flutterwave` (default) or `paystack` |
| `FLW_SECRET_KEY`, `FLW_ENCRYPTION_KEY`, `FLW_WEBHOOK_HASH` | With Flutterwave | Test secret key, 3DES encryption key (test card pay-ins), webhook secret hash |
| `FLW_BASE_URL`, `FLW_SANDBOX_BVN`, `FLW_TEST_TRANSFER_SUFFIX` | No | Defaults: Flutterwave v3 API, sandbox BVN `12345678901`, suffix `_PMCKDU_1` |
| `PAYSTACK_SECRET_KEY` | Yes (KYC) | Paystack test key from a verified business. Used for BVN validation (KYC), the backup account-name lookup, and payments if `PAYMENT_PROVIDER=paystack` |
| `PAYSTACK_BASE_URL`, `PAYSTACK_DVA_PREFERRED_BANK` | No | Defaults: `https://api.paystack.co`, `test-bank` |
| `RESEND_API_KEY` | No | Without it emails are logged instead of sent |
| `EMAIL_FROM` | No | Default `PaySplit <onboarding@resend.dev>` |
| `PUBLIC_BASE_URL` | No | Public URL of the API (webhook callbacks, docs). Default `http://localhost:3000` |
| `FRONTEND_URL` | No | Where auth emails redirect. Default `http://localhost:5173` |
| `CORS_ORIGINS` | No | Comma-separated allowlist. Default `*` |
| `ADMIN_EMAILS` | No | Comma-separated emails that get the ADMIN role on sign-up |
| `CRON_SECRET` | No | 16+ chars. Required to call `POST /v1/internal/cron/tick` |
| `RUN_WORKER` | No | Run the in-process job worker and scheduler. Default `true` |
| `LIMIT_VERIFIED_SINGLE_TRANSFER_KOBO`, `LIMIT_VERIFIED_DAILY_OUTFLOW_KOBO` | No | Tier 1 limits. Defaults ₦2,000,000 and ₦5,000,000 |
| `NODE_ENV`, `PORT`, `LOG_LEVEL` | No | Defaults `development`, `3000`, `info` |
<!-- END AUTO-GENERATED -->

### Tests

```bash
npm test         # 35 tests: allocation engine + end-to-end flows against a real Postgres
npm run typecheck
```

The tests use a real Postgres database (`paysplit_test`, created automatically) and in-memory provider fakes, so they run offline. The running service always uses the real sandboxes.

### Sandbox accounts (all free)

| Service | Where | Env vars |
|---|---|---|
| Supabase (Auth + Postgres) | supabase.com → new project → Settings → API / Database | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL`, `DIRECT_URL` |
| Flutterwave (test mode) | dashboard.flutterwave.com → Settings → API keys, Webhooks, Whitelisted IP addresses | `FLW_SECRET_KEY` (`FLWSECK_TEST-...`), `FLW_ENCRYPTION_KEY`, `FLW_WEBHOOK_HASH` (any random string, also entered as the webhook "Secret hash"); webhook URL `<API>/v1/webhooks/flutterwave`; add the server's IP to the whitelist for transfers |
| Paystack (test mode) | dashboard.paystack.com → Settings → API Keys & Webhooks | `PAYSTACK_SECRET_KEY` (`sk_test_...`): BVN validation for KYC (needs a verified business) and the backup account-name lookup. Set `PAYMENT_PROVIDER=paystack` to use Paystack for everything (webhook `<API>/v1/webhooks/paystack`) |
| Resend | resend.com → API Keys | `RESEND_API_KEY` (without a verified domain it only delivers to your own address) |

In Supabase, go to Authentication → URL Configuration and add `FRONTEND_URL` as a redirect URL.

### Deploy (Render free tier)

1. Push to GitHub. In Render, choose **New → Blueprint** and pick the repo (`render.yaml`).
2. Fill in the secret env vars, copying `DATA_ENCRYPTION_KEY` from your local `.env` (every environment sharing the database must use the same key). Set `PUBLIC_BASE_URL` to the Render URL; Render adds a suffix if the name is taken. Migrations run on start (`npm start`).
3. In Flutterwave (test mode) → Settings → Webhooks, set the URL to `https://<app>.onrender.com/v1/webhooks/flutterwave` and the secret hash to the same value as `FLW_WEBHOOK_HASH`.
4. In GitHub, add the repository secrets `API_URL` and `CRON_SECRET` (copy the value Render generated) for the scheduler heartbeat workflow.
5. Make yourself an admin: add your email to `ADMIN_EMAILS` before signing up, or run `npm run make-admin -- you@example.com`.

---

## API at a glance

There are 52 routes in total; [`/docs`](https://paysplit-api-w2ue.onrender.com/docs) has every request and response schema.

| Area | Endpoints |
|---|---|
| Auth | `POST /v1/auth/signup`, `signin`, `refresh`, `signout`, `verify-email`, `resend-verification`, `password/forgot`, `password/reset`, `password/change` |
| Profile | `GET/PATCH/DELETE /v1/me`, `GET /v1/me/export` |
| KYC | `GET /v1/kyc`, `POST /v1/kyc/verifications` |
| Salary account | `GET /v1/salary-account`, `POST /v1/salary-account/retry` |
| Wallets | `GET/POST /v1/wallets`, `GET/PATCH/DELETE /v1/wallets/{id}`, `POST /v1/wallets/{id}/move-to-salary` |
| Beneficiaries | `GET /v1/banks`, `POST /v1/beneficiaries/resolve`, `GET/POST /v1/beneficiaries`, `GET/PATCH/DELETE /v1/beneficiaries/{id}` |
| Rules | `GET/POST /v1/rules`, `GET/PATCH/DELETE /v1/rules/{id}`, `POST /v1/rules/{id}/activate`, `pause`, `resume` |
| Splits | `GET /v1/splits/preview`, `POST /v1/splits/run-now`, `GET /v1/splits`, `GET /v1/splits/{id}` |
| Records | `GET /v1/transactions` (filter and search), `GET /v1/transactions/{id}`, `GET /v1/transactions/{id}/receipt?format=pdf`, `GET /v1/statements?format=csv\|pdf` |
| Home | `GET /v1/dashboard`, `GET /v1/notifications`, `POST /v1/notifications/{id}/read`, `read-all` |
| Admin | `stats`, `users`, `users/{id}`, `users/{id}/kyc-review`, `users/{id}/payins`, `payins`, `salary-payments`, `reconciliation`, `audit-logs` |
| System | `GET /v1/health`, `POST /v1/webhooks/flutterwave`, `POST /v1/webhooks/paystack`, `POST /v1/internal/cron/tick` |

Conventions:
- Bearer tokens.
- Amounts in kobo.
- Cursor pagination (`limit`, `cursor`, then `nextCursor`).
- Errors look like `{ error: { code, message, details? }, requestId }`, and the codes are stable.

## Decisions and trade-offs

- **The pay cycle follows confirmed money, not the calendar.** Splitting on a date when the salary hasn't arrived would either fail or spend money that isn't there. The calendar is used for reminders and the missed-run catch-up.
- **Percentages apply to the original salary** (as the PRD says), so a rule's meaning doesn't depend on its priority.
- **Fixed rules are skipped, not part-paid**, when funds run short. A partial payment to a family member is more surprising than a clear "skipped" with the reason.
- **Tier limits:**
  - Tier 0 (unverified): no outbound money at all.
  - Tier 1 (KYC approved): ₦2,000,000 per transfer and ₦5,000,000 per rolling 24 hours (configurable).

  The brief gives no figures, so these are placeholders.
- **The Postgres job queue instead of Redis/BullMQ:** one fewer free service to run. Jobs are written in the same transaction as the money movement (the outbox pattern), so a queued payout can never refer to a split that didn't commit, or vice versa.
- **Not built (out of scope or no free sandbox):** MFA, push/SMS notifications, linking a personal bank account, and non-Nigerian KYC adapters (the port and region router are ready for them).
