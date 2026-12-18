# VYBE MONEY — Payment Rails Backend MVP

Separated service (own Render service, own repo) for VYBE MONEY™.
**VYBE MONEY is not a bank. No sponsor bank is signed yet.** Until a
sponsor/BaaS agreement is signed and provider credentials are entered by
Austin in Render, every money path returns honest `NOT_CONFIGURED` /
`BLOCKED_NOT_CONFIGURED` and **zero ledger entries post**. Nothing here
simulates settled real money.

## What's built (production-shaped)
- **Double-entry ledger**, integer cents only, balanced journals, trial balance.
- **Accounts/wallets** sponsor-gated; available vs held balances; holds/releases.
- **Reserve / negative-balance guard**: user wallets can never go negative;
  only named system clearing/reserve accounts may.
- **P2P pay/request intents**, idempotent (`Idempotency-Key`, replay + conflict),
  gross/fee/net quotes.
- **Rails adapter interfaces**: ACH pull/push, RTP push + Request-for-Payment,
  FedNow push + Request-for-Payment, debit-card pull, instant card push (OCT),
  internal VYBE-to-VYBE subledger transfer.
- **Settlement states**: CREATED → SUBMITTED → PENDING_SETTLEMENT → SETTLED /
  RETURNED / REVERSED / FAILED / CANCELED. External rails settle only on
  provider confirmation; ACH/card returns post linked reversal journals;
  return-after-spend opens a human recovery case (never forces negative).
- **Reconciliation**: ledger vs provider feed, break types
  (PROVIDER_ONLY / LEDGER_ONLY / AMOUNT_MISMATCH / STATE_MISMATCH), breaks
  queued for humans, never auto-adjusted.
- **Fees/limits** configurable (bps + min cents; per-tier tx/daily/weekly/monthly).
  Defaults are placeholders for Austin + counsel/compliance confirmation.
- **Velocity/fraud rules** (intent burst, new-payee burst, structuring band)
  → HELD_FOR_REVIEW + human queue. No automated rejection of a person.
- **BSA transaction monitoring queue** (large/aggregate thresholds) for human
  BSA review. CTR/SAR filing is a human regulated process, not automated.
- **KYC**: Stripe Identity live session create/status (document + selfie + ID number,
  SSN/ID collected by Stripe only, never typed/stored by VYBE), webhook
  signature verification + state mapping, human final review before approval.
- **OFAC/sanctions queue shape**: normalized-name screening request queued for
  human review; live list matching is sponsor/provider-gated.
- **Admin review queue** (KYC / sanctions / BSA / fraud / returns / recon),
  human disposition with reviewer identity required.
- **Audit hash chain** (SHA-256, UTC + America/New_York), verifiable.
- Sensitive fields (SSN, PAN, CVV, routing/account numbers, PIN/password)
  are rejected everywhere.

## Sponsor/BaaS candidates (adapter interface ready)
Unit · Treasury Prime · Synctera · Stripe Treasury (Cross River sponsor).
Selection requires: signed agreement, BSA/AML program + compliance officer,
KYC provider live, counsel review, Austin approval. Adapter reports
`configured` only when provider env is present **and**
`MONEY_SPONSOR_APPROVED=true`.

## Run / test
```
npm test        # 12 tests, node:test, no dependencies
npm start       # PORT env, default 10000
```

## Deploy (Render free, parent/Austin handle)
New Web Service from this repo/zip, build `npm ci --no-audit --no-fund`
(no dependencies), start `node src/server.js`, health check `/health`.
Free tier sleeps; keepalive like other VYBE services. Durable store
(Postgres/Firestore) is a launch gate — MVP state is in-memory.

## Env names only (values entered by Austin in Render, never in code/chat)
```
PORT
MONEY_SPONSOR_PROVIDER            # unit|treasury_prime|synctera|stripe_treasury
MONEY_SPONSOR_APPROVED            # true only after signed agreement + approval
UNIT_API_KEY  UNIT_ORG_ID
TREASURY_PRIME_API_KEY  TREASURY_PRIME_API_SECRET
SYNCTERA_API_KEY
STRIPE_SECRET_KEY  STRIPE_TREASURY_ENABLED
MONEY_KYC_LIVE                    # true only when Stripe Identity permission live
STRIPE_IDENTITY_WEBHOOK_SECRET
MONEY_ADMIN_TOKEN_SECRET
MONEY_FEE_*_BPS / MONEY_LIMIT_*_CENTS / MONEY_VELOCITY_* / MONEY_BSA_*  # optional tuning
```

## Routes
`GET /health /ready /money/fees /money/limits /money/rails`
`POST /money/users` · `POST /money/accounts` (gated) ·
`GET /money/accounts/:userId/balance`
`POST /money/p2p/intents` (Idempotency-Key) · `GET /money/p2p/intents/:id` ·
`POST /money/p2p/intents/:id/cancel` · `POST /money/fees/quote`
`POST /money/kyc/verification-session` · `GET /money/kyc/status?userId=` ·
`POST /money/webhooks/stripe-identity` · `POST /money/sanctions/screen`
Admin (`x-vybe-admin-secret`): `GET /admin/review-queue` ·
`POST /admin/review/:id/disposition` · `POST /admin/reconciliation` ·
`POST /admin/settlement` · `POST /admin/returns` ·
`GET /admin/audit` · `GET /admin/trial-balance`

## Honest gates before real money
Sponsor/BaaS signed · BSA/AML program + officer · KYC live + human review
staffed · sanctions list source live · durable ledger store · provider
webhooks (settlement/returns) wired per chosen provider · fee/limit
disclosures counsel-approved · state money-transmitter analysis (sponsor
model) · device proof with Money app.

## Stripe Identity live wiring (2026-12-18)
- `POST /money/kyc/verification-session` {userId} + optional Idempotency-Key: when `MONEY_KYC_LIVE=true` and `STRIPE_SECRET_KEY` set (Austin in Render only), creates real VerificationSession at api.stripe.com, returns hosted `url` + `clientSecret` (sensitive, no-store, never logged/stored/audited). Gate off = NOT_CONFIGURED, no session/charge.
- `GET /money/kyc/status?userId=&refresh=true` retrieves session from Stripe, maps status, verified -> human review queue.
- Webhook `POST /money/webhooks/stripe-identity` verify `STRIPE_IDENTITY_WEBHOOK_SECRET` signature, identity.verification_session.* events, deduped human KYC queue, no auto-approve.
- Optional `MONEY_KYC_RETURN_URL`. Austin steps: set STRIPE_SECRET_KEY (Identity Write restricted key) + webhook secret + MONEY_KYC_LIVE=true in Render; create Stripe webhook endpoint to https://vybe-money.onrender.com/money/webhooks/stripe-identity subscribed identity.verification_session.*
