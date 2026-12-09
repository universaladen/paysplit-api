# Tool choices

Every tool below is free to use, with no paid subscription. Each third-party integration runs against the provider's real sandbox, not a mock. Fakes are used only inside the automated tests.

## Language and framework

| Choice | Why |
|---|---|
| **TypeScript on Node.js 22** | One type system from the database schema to the API docs, and fast to develop in within a 3-day timebox. Native `BigInt` lets money be exact integer kobo with no float risk. Flutterwave, Paystack and Supabase all have strong JS ecosystems. |
| **Fastify 5** | Fast, with clean plugin scoping. That scoping is what lets the webhook route read the *raw* body for HMAC verification while every other route parses JSON. It has first-class rate limiting, Helmet and Swagger plugins. |
| **Zod + fastify-type-provider-zod** | One schema validates each request, types the handler, and generates the OpenAPI spec. The docs can't drift from the code, which matters because a separate frontend and mobile team builds against them. |
| **@fastify/swagger + swagger-ui** | Serves an always-current OpenAPI 3 spec at `/openapi.json` and interactive docs at `/docs`. |

## Data

| Choice | Why |
|---|---|
| **PostgreSQL** (Supabase free tier in production, Docker locally) | Money needs real transactions, row locks (`SELECT ... FOR UPDATE`), advisory locks, partial unique indexes, CHECK constraints and triggers. All of these are used here to enforce invariants *in the database* as well as in code: an append-only ledger, balanced journal entries, one rule per destination, and one automatic split per salary payment. |
| **Prisma 6** | Type-safe queries and versioned SQL migrations. Raw SQL is used where precision matters: the locks, the job-claim query (`FOR UPDATE SKIP LOCKED`), and the money-safety migration. |
| **Postgres as the job queue** (custom, around 150 lines) | Durable retries and scheduling without adding Redis. Jobs are written in the same transaction as the money movement (transactional outbox), so a payout can't be queued for a split that rolled back. `SKIP LOCKED` makes it safe to run on more than one instance. |

## Third-party sandboxes

| Need | Choice | Why |
|---|---|---|
| **Authentication** | **Supabase Auth** | A real hosted provider covering sign-up, email verification, sign-in, refresh-token sessions and password reset. We never handle password storage. Tokens are verified locally against the project's JWKS, so there's no network hop per request. It's in the same free project as the database. |
| **KYC (Nigeria)** | **Paystack** BVN validation (test mode) | Paystack confirms that a BVN belongs to the holder of a given bank account and that the names match. It works in test mode on a verified Paystack business, so it is a real sandbox check, not a mock. Its limitation: no selfie, so no liveness or face match. PaySplit records those checks as "not performed", not "passed". |
| **Payments** | **Flutterwave** test mode | It provides what the product needs in one test environment: static virtual accounts (the per-user salary collection account), bank account name resolution, transfers with caller-supplied references (provider-side idempotency), transfer lookup by reference (for reconcile-before-retry), a published test card for admin pay-ins, and webhooks signed with a secret hash. Test mode means no real money moves. |
| **Payments (first choice, kept as an adapter)** | **Paystack** test mode | Paystack was the original choice for the same reasons, but its test account refused to create Dedicated Virtual Accounts and transfers without business approval. Because payments sit behind a `PaymentProvider` port, switching to Flutterwave meant adding one adapter. The Paystack adapter remains (`PAYMENT_PROVIDER=paystack`), and its resolve endpoint is used as a backup account-name lookup when Flutterwave's sandbox lookup is down. |
| **Email** | **Resend** | A simple HTTP API with a generous free tier, plus support for an `Idempotency-Key` header, so a retried email job never sends twice. |

## Hosting and operations

| Choice | Why |
|---|---|
| **Render** (free web service) | Free, deploys straight from GitHub via `render.yaml`, gives a public HTTPS URL (needed for provider webhooks), supports health checks and runs a long-lived Node process (needed for the worker). Vercel's serverless model fits webhooks and a background worker poorly. |
| **GitHub Actions** | CI runs the type check and the full test suite against a Postgres service container. A scheduled workflow calls `POST /v1/internal/cron/tick` every 10 minutes, so the scheduler still runs when the free host is asleep. Missed splits and stuck payouts are caught up on every tick. |
| **Docker** | Local Postgres for development and tests. A `Dockerfile` is included for any container host. |

## Testing

| Choice | Why |
|---|---|
| **Vitest** | Fast and TypeScript-native. There are 35 tests. The pure allocation engine is unit- and property-tested (500 random rule sets never over-allocate). The end-to-end flows run through the real HTTP layer against a real Postgres database. They cover the brief's 600k example, duplicate webhooks, failed, pending, timed-out and reversed transfers, concurrent Run Now, KYC gating, manual review, user isolation, the ledger's immutability admin pay-ins, and the Flutterwave adapter's amount conversion, webhook signatures and event mapping. |
| **In-memory provider fakes** (tests only) | They let tests inject failures that real sandboxes can't produce on demand, such as a timeout after the provider *did* accept a transfer. |

## Libraries kept deliberately small

`jose` (JWT/JWKS verification), `@supabase/supabase-js` (auth calls only), `pdfkit` (receipts and statements), and `@fastify/helmet`, `cors` and `rate-limit`. Flutterwave and Paystack are called with plain `fetch` through a small wrapper. It enforces timeouts and classifies errors as retryable (network, 5xx, 429) or final (4xx). That classification is what lets the payout state machine tell an *uncertain* outcome apart from a definite failure.

## What did not work, and what was done about it

Free sandboxes have limits. These came up during the build and are documented rather than hidden:

| Problem | What was done |
|---|---|
| Paystack's test account would not create virtual accounts or send transfers. | Switched to Flutterwave through a new adapter; Paystack stays as an option. |
| Flutterwave's sandbox account-name lookup returns HTTP 503 for every account. | Falls back to Paystack's resolve endpoint (a real sandbox, limited to a few lookups a day in test mode). |
| Flutterwave test transfers return "merchant is not enabled to make transfers" until support enables payouts. | Requested from Flutterwave. Meanwhile a refused transfer follows the designed failure path: marked failed, held money released to the salary account, user notified. |
| Dojah (the first KYC choice, with liveness and face match) gates sandbox access behind a sales onboarding step that didn't complete in time. Flutterwave's BVN check needs merchant approval, and Youverify requires a work email. | Dropped Dojah and used Paystack BVN validation, which works in test mode on a verified business. The trade-off is no liveness check; the KYC port and decision logic already support providers that have one. |

