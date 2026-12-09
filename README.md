# PaySplit API

The backend for PaySplit: it takes a user's incoming salary and splits it into **wallets** (internal savings pots) and **beneficiaries** (other people's bank accounts) according to rules the user sets, automatically every pay cycle, keeping an exact record of every naira that moves.

- **Live API:** `https://paysplit-api.onrender.com` (interactive docs at [`/docs`](https://paysplit-api.onrender.com/docs), spec at [`/openapi.json`](https://paysplit-api.onrender.com/openapi.json))
- **OpenAPI spec:** [`openapi.json`](openapi.json)
- **Postman collection:** [`postman/PaySplit.postman_collection.json`](postman/PaySplit.postman_collection.json)
- **curl walkthrough:** [`docs/API_EXAMPLES.md`](docs/API_EXAMPLES.md)
- **Tool choices and why:** [`docs/TOOLS.md`](docs/TOOLS.md)

> The free host sleeps when idle, so the first request after a quiet spell can take ~30 seconds.

---

## What it does

Using the brief's example: a user earns 600,000 and sets 10% to tithe, 100,000 to their mother, 50,000 to their brother, and 200,000 to savings.

```
Salary 600,000 arrives in the user's dedicated salary account (Paystack virtual account)
   │  provider webhook ─► stored once ─► ledger credit ─► one automatic split queued
   ▼
Priority 1  Tithe 10%        →  60,000   wallet (ledger move, instant)
Priority 2  Mum 100,000      → 100,000   bank transfer (held, then settled by Paystack)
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
  adapters/      Supabase Auth, Dojah, Paystack, Resend
  routes/        Fastify routes; Zod schemas generate the OpenAPI spec
```

The core depends only on the **ports**. Each third party sits behind an adapter, so swapping Paystack for Flutterwave, or adding a non-Nigerian KYC provider, means adding an adapter. KYC already goes through a region router that picks the provider from the user's country.

### Money correctness

| Concern | How it is handled |
|---|---|
| No floats | All amounts are integer **kobo** (`BigInt` in code, `BIGINT` in Postgres). The API takes and returns `...Kobo` integers. |
| Nothing lost or created | **Double-entry ledger.** Every movement is a journal entry whose postings sum to zero. This is checked in code and by a deferred **database constraint trigger**. Balances are always *derived* from postings, never stored. |
| Auditable | Ledger tables are **append-only**: a DB trigger rejects any `UPDATE` or `DELETE`. Corrections (failed or reversed transfers) are new entries. |
| Rounding | Percentages are stored as basis points and **floored to the kobo**, so rounding can never over-allocate. The leftover fraction stays in the salary account. |
| Over-allocation | At runtime a rule is either fully funded or skipped. Total allocated can never exceed available funds (property-tested over 500 random rule sets). On activation, rules adding up to more than 100%, or more than the user's declared salary, are rejected. |
| Reconciliation | `GET /v1/admin/reconciliation` checks that the ledger nets to zero, payout clearing equals in-flight transfers, settled payouts equal successful transfers, and pay-ins match salary payments. Provider and ledger mismatches are recorded and listed there. |

**Ledger accounts.** `USER_SALARY` and `USER_WALLET` hold each user's funds. `SYS_PROVIDER_SETTLEMENT` holds money received at Paystack. `SYS_PAYOUT_CLEARING` holds money waiting on a transfer. `SYS_PAYOUTS_SETTLED` records money that has left.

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

1. **Webhooks** are verified with HMAC-SHA512 and stored under a unique event key before processing. Redeliveries are acknowledged and ignored.
2. **Salary payments** are unique by provider reference. A Postgres advisory lock means a webhook and a status check racing each other credit the money only once.
3. **Automatic splits** have the idempotency key `auto:<salaryPaymentId>` plus a partial unique index. One salary payment can only ever be split automatically once, whatever the number of webhook deliveries, retries or scheduler catch-ups.
4. **Run Now and wallet moves** require an `Idempotency-Key` header. The first response is stored and replayed for retries (`Idempotent-Replayed: true`). The user's salary ledger account is **row-locked** during a split, so concurrent runs queue up instead of double-spending.
5. **Transfers** reuse our reference as Paystack's transfer reference, so the provider itself refuses duplicates. Before any retry, the worker **asks Paystack whether the transfer already exists** and only resends if it never arrived. A timeout is `RETRYING`, never `FAILED`. Funds are released only once failure is confirmed.
6. **State transitions** are conditional updates (`WHERE status IN (...)`), so final states never regress. A late `transfer.failed` after `transfer.success` is ignored and logged as a reconciliation mismatch.

Each of these has an automated test (see `test/flow.test.ts`).

### Scheduling

There is no separate cron server. A **durable Postgres job queue** is claimed with `FOR UPDATE SKIP LOCKED`, so it's safe across instances. Jobs retry with exponential backoff.

The *pay cycle* is driven by **confirmed salary arrival**: when money lands, its split is queued in the same database transaction. The expected salary day is only for reminders and never triggers a split on its own (as the PRD requires).

The scheduler runs every minute in-process, plus a GitHub Actions heartbeat every 10 minutes that wakes the free-tier host. Each run does the following:
- re-queues jobs from crashed workers
- **catches up missed splits** (any salary payment that has no automatic split)
- reconciles stuck payouts with Paystack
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
  - Selfies are sent to Dojah and never kept.
  - Logs redact auth headers and signatures.
- **Validation:** every input is checked with Zod, which also generates the docs. CSV exports neutralise spreadsheet formulas.
- **Rate limiting** applies globally and is stricter on auth, KYC and money endpoints. Helmet sets security headers. CORS has an allowlist.
- **Audit log** records sign-ups and sign-ins, profile changes, KYC submissions and reviews, wallet, beneficiary and rule changes, money moves, admin views and pay-ins, and reconciliation mismatches.
- **Secrets** live only in environment variables, never in the repo.

### KYC (Nigeria, Dojah sandbox)

`POST /v1/kyc/verifications` takes a BVN or NIN plus a selfie and runs three checks:
1. **Liveness** on the selfie.
2. **ID lookup.**
3. **Selfie-to-ID face match**, plus a name match against the profile.

The checks map to the PRD statuses:

| Result | Status |
|---|---|
| All checks pass | `APPROVED`, then the salary account is created |
| Name mismatch | `PENDING_REVIEW`, an admin decides via `/admin/users/{id}/kyc-review` (approval is refused if a mandatory check failed) |
| ID not found or liveness failed | `ACTION_REQUIRED` |
| Face mismatch | `REJECTED` |
| Legal name changed after approval | `REVERIFICATION_REQUIRED` |

Sandbox test IDs: BVN `22222222222`, NIN `70123456789`.

### Payments (Paystack test mode)

- **Salary account:** a Paystack **Dedicated Virtual Account**, created once KYC passes. Splits are funded only from this collection account, never by debiting the user's own bank.
- **Pay-in:** a `charge.success` webhook (or the verify-endpoint fallback) credits the ledger and starts the split.
- **Admin test pay-in:** `POST /v1/admin/users/{id}/payins` makes a test-mode charge tagged with the user. Paystack confirms it with the **same** `charge.success` event as a real salary, so it runs exactly the same code path.
- **Beneficiaries:** the account name is checked through Paystack's resolve endpoint before saving, and payouts go out as Paystack transfers.
- **Wallets** are internal ledger accounts. The money physically stays in the PaySplit Paystack balance, and wallet allocations and moves back to salary are instant ledger entries.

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

### Tests

```bash
npm test         # 27 tests: allocation engine + end-to-end flows against a real Postgres
npm run typecheck
```

The tests use a real Postgres database (`paysplit_test`, created automatically) and in-memory provider fakes, so they run offline. The running service always uses the real sandboxes.

### Sandbox accounts (all free)

| Service | Where | Env vars |
|---|---|---|
| Supabase (Auth + Postgres) | supabase.com → new project → Settings → API / Database | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL`, `DIRECT_URL` |
| Paystack (test mode) | dashboard.paystack.com → Settings → API Keys & Webhooks | `PAYSTACK_SECRET_KEY` (`sk_test_...`); set the webhook URL to `<API>/v1/webhooks/paystack` |
| Dojah (sandbox) | app.dojah.io → Developers → Configuration | `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` |
| Resend | resend.com → API Keys | `RESEND_API_KEY` (without a verified domain it only delivers to your own address) |

In Supabase, go to Authentication → URL Configuration and add `FRONTEND_URL` as a redirect URL.

### Deploy (Render free tier)

1. Push to GitHub. In Render, choose **New → Blueprint** and pick the repo (`render.yaml`).
2. Fill in the secret env vars. Set `PUBLIC_BASE_URL` to the Render URL. Migrations run on start (`npm start`).
3. Set the Paystack webhook URL to `https://<app>.onrender.com/v1/webhooks/paystack`.
4. In GitHub, add the repository secrets `API_URL` and `CRON_SECRET` (copy the value Render generated) for the scheduler heartbeat workflow.
5. Make yourself an admin: add your email to `ADMIN_EMAILS` before signing up, or run `npm run make-admin -- you@example.com`.

---

## API at a glance

There are 51 routes in total; [`/docs`](https://paysplit-api.onrender.com/docs) has every request and response schema.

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
| System | `GET /v1/health`, `POST /v1/webhooks/paystack`, `POST /v1/internal/cron/tick` |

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
