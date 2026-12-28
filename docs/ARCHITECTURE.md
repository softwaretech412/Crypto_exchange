# Architecture

Institutional Digital Asset & Cross-Border Treasury Platform.

Contents: [Requirements analysis](#0-requirements-analysis) ·
[1 System](#1-system-architecture) ·
[2 Directories](#2-directory-structure) ·
[3 Data model](#3-entity-relationship-design) ·
[4 Backend](#4-backend-service-architecture) ·
[5 Frontend](#5-frontend-page-structure) ·
[6 Integrations](#6-third-party-integration-requirements) ·
[7 Security](#7-security-architecture) ·
[8 Compliance](#8-compliance-architecture) ·
[9 Roadmap](#9-development-roadmap)

Current build state is in [STATUS.md](STATUS.md). This document describes the design; where
something is designed but not yet built, the roadmap says so.

## 0. Requirements analysis

The platform **instructs and observes** regulated institutions. It never holds money itself, so every
balance or settlement it shows is a claim made by somebody else. Five rules follow from that, and
they are enforced in code or in the database rather than by convention:

| # | Rule | Enforced by |
|---|---|---|
| R1 | A balance exists only if a connected provider or blockchain node reported it. No screen or endpoint can type one in. | `BalanceSnapshot` is written only by `BalancesService` from an adapter response, with source and as-of time |
| R2 | A transaction is `SETTLED` only with settlement evidence. | Database check constraint: `SETTLED` and `RECONCILED` require `settlementEvidence` |
| R3 | A check that cannot run has not passed. | Missing screening or exchange rate puts the transaction on hold; a missing balance blocks it |
| R4 | Nobody authorises their own transaction. | Service check, plus a database trigger on `Approval` |
| R5 | History cannot be rewritten. | Append-only triggers and a hash-chained audit log |

**Consequences for certain asset claims.** SWIFT is messaging, not a store of funds. A "DTC record",
"server-to-server balance", screenshot, or MT103 copy is not money. There is deliberately no path to
enter such a claim as a balance: the account must be readable through a contracted provider.

**Decisions that need a business owner**

- Which legal entity operates the platform, and under which licences (US MSB/MTL, EU MiCA CASP/EMI).
  The design assumes that licensed partners execute all payments, custody and conversion.
- Which provider contracts will be signed (section 6).
- The compliance policy values: thresholds, jurisdictions, retention. Shipped defaults are placeholders
  that a compliance officer must approve.

## 1. System architecture

```mermaid
flowchart TB
  U[Institution users] --> WEB[Next.js web app]
  S[Platform compliance staff] --> WEB
  WEB -->|REST /api/v1| API[NestJS API]
  WEB <-->|WebSocket| API
  subgraph Trust boundary: platform
    API --> CORE[Transaction lifecycle]
    CORE --> COMP[Compliance engine]
    CORE --> LED[Double-entry ledger]
    CORE --> AUD[Hash-chained audit]
    W[Worker: submit, settle, reconcile] --> CORE
    API --> PG[(PostgreSQL)]
    W --> PG
    API --> RD[(Redis: rate limits, socket fan-out)]
  end
  W --> P1[Banking adapter]
  W --> P2[Custody adapter]
  W --> P3[Conversion adapter]
  W --> P4[Investment custodian adapter]
  W --> P5[Own chain nodes]
  COMP --> P6[Sanctions and PEP adapter]
```

A **modular monolith**, with API and worker able to run as separate processes from one image
(`WORKER_ENABLED`). Financial state changes need one ACID transaction across transaction, ledger and
audit rows; splitting these into services now would replace that with sagas. The module boundaries and
the provider ports are the seams for later extraction.

**Postgres is the source of truth, including for work queues.** The worker claims work by conditional
status update, so nothing depends on Redis durability. Losing Redis loses no financial state.

## 2. Directory structure

```
apps/
  api/
    prisma/            schema, migrations (tables, then integrity constraints)
    scripts/           local Postgres, test runner
    src/
      common/          errors, guards, decorators, money, crypto
      config/          environment validation (process refuses to start if invalid)
      database/        Prisma client
      audit/           hash-chained log
      auth/            passwords, TOTP, sessions, JWT
      organizations/   KYB, members, beneficial owners
      accounts/        bank, custody, watch-only and investment accounts; balances
      documents/       encrypted evidence files
      counterparties/  payees and withdrawal addresses
      compliance/      rules, screening, holds, alerts, source of funds
      transactions/    state machine, approvals, worker
      ledger/          journal and reconciliation
      integrations/    ports and one directory per provider
      treasury/        portfolio view
      reports/         exports
      access/          requests that need a second person, software clients
      mail/            outgoing email
      ops/             metrics, problem detection, alert emails
      realtime/        WebSocket gateway
      cli/             staff bootstrap, network check
    test/              unit and end-to-end suites; test doubles live only here
  web/
    src/app/           one route per navigation item
    src/components/    shell, primitives, charts
    src/lib/           API client, session, formatting
docs/                  this file, status, deployment, provider notes
infra/                 compose file, Dockerfiles, Prometheus rules
.github/workflows/     CI
```

## 3. Entity relationship design

```mermaid
erDiagram
  Organization ||--o{ User : employs
  User ||--o{ Session : opens
  Organization ||--o{ BeneficialOwner : declares
  Organization ||--o{ FinancialAccount : owns
  Organization ||--o{ Counterparty : pays
  FinancialAccount ||--o{ BalanceSnapshot : "reported by provider"
  FinancialAccount ||--o{ SourceOfFunds : "evidenced by"
  Organization ||--o{ Transaction : initiates
  FinancialAccount ||--o{ Transaction : funds
  Counterparty ||--o{ Transaction : receives
  Transaction ||--o{ TransactionEvent : "history"
  Transaction ||--o{ Approval : "authorised by"
  Transaction ||--o{ ComplianceCheck : "screened by"
  Transaction ||--o{ ComplianceAlert : raises
  Transaction ||--o| JournalEntry : "posts on settlement"
  JournalEntry ||--|{ JournalLine : contains
  Transaction ||--o{ ReconciliationException : "breaks into"
  Organization ||--o{ AuditLog : records
  FinancialAccount ||--o{ Deposit : receives
  Organization ||--o{ AccessRequest : "members and recoveries"
  Organization ||--o{ ApiClient : "lets read"
  Organization ||--o| IdentityProvider : "signs in with"
```

- **Money** is `numeric(38,18)` in Postgres, `Decimal` in code and a string in JSON. Never a float.
- **Idempotency**: unique `(organizationId, idempotencyKey)` plus a request hash. Reusing a key with a
  different body is an error, not a replay.
- **Append-only tables**: `AuditLog`, `TransactionEvent`, `Approval`, `ComplianceCheck`,
  `BalanceSnapshot`, `Deposit`, `JournalEntry`, `JournalLine`. Triggers reject update, delete and truncate.
- **Balanced ledger**: a deferred constraint trigger rejects a commit where any journal entry does not
  net to zero for each asset.
- **Users** belong to one institution, or to none if they are platform staff. A person working for two
  institutions has two logins.
- **Tenancy**: every tenant row carries `organizationId`, and queries take it from the token, never from
  the request. Row-level security is on the roadmap as a second layer.

## 4. Backend service architecture

### Transaction lifecycle

```mermaid
stateDiagram-v2
  [*] --> INITIATED
  INITIATED --> ACCOUNT_VERIFIED
  ACCOUNT_VERIFIED --> FUNDS_VALIDATED
  FUNDS_VALIDATED --> PENDING_APPROVAL: all checks pass
  INITIATED --> COMPLIANCE_HOLD
  ACCOUNT_VERIFIED --> COMPLIANCE_HOLD: source of funds
  FUNDS_VALIDATED --> COMPLIANCE_HOLD: a check needs review
  FUNDS_VALIDATED --> BLOCKED: prohibited
  COMPLIANCE_HOLD --> PENDING_APPROVAL: released by platform compliance
  COMPLIANCE_HOLD --> BLOCKED
  PENDING_APPROVAL --> AUTHORIZED: quorum of others, each with MFA
  PENDING_APPROVAL --> REJECTED
  PENDING_APPROVAL --> CANCELLED
  AUTHORIZED --> SUBMITTING: worker claims
  AUTHORIZED --> FAILED: conditions changed since approval, nothing sent
  SUBMITTING --> SUBMITTED: provider accepted
  SUBMITTING --> FAILED: provider refused
  SUBMITTING --> NEEDS_REVIEW: outcome unknown
  NEEDS_REVIEW --> SUBMITTED: found at provider
  SUBMITTED --> SETTLED: settlement evidence
  SUBMITTED --> FAILED
  SETTLED --> RECONCILED: matched to an independent record
  SETTLED --> NEEDS_REVIEW: returned after settlement
  RECONCILED --> NEEDS_REVIEW: returned within 30 days
  NEEDS_REVIEW --> RETURNED: bank confirms the money is back, closed by platform compliance
```

`SUBMITTING` is committed **before** the provider is called. If the process dies or the call times out,
the platform does not know whether money moved, so it never retries blindly: the item becomes
`NEEDS_REVIEW` and is resolved by looking the transaction up at the provider by its reference.

### Ports

Business modules depend on interfaces, never on a vendor: `BankingPort`, `CustodyPort`,
`ConversionPort`, `InvestmentPort`, `ScreeningPort`, `ChainPort`, `RatesPort`. The registry returns an
adapter only when it is configured. Otherwise the call fails with `INTEGRATION_NOT_CONFIGURED`.
No simulated adapter ships in `src/`.

### API surface

`/api/v1`: `auth`, `organizations`, `accounts` (banking, wallets, investments), `counterparties`,
`transactions` (payments, withdrawals, conversions, redemptions), `compliance`, `treasury`, `reports`,
`audit`, `integrations`, `health`. OpenAPI is served at `/api/docs`. Errors share one shape:
`{ error: { code, message, details?, requestId } }`.

## 5. Frontend page structure

| Route | Purpose |
|---|---|
| `/overview` | Portfolio value, pending work, recent transactions, integration state |
| `/banking` | Bank accounts, provider balances, incoming payments, payment initiation |
| `/investments` | Custodied holdings, redemption requests |
| `/digital-assets` | Holdings by asset and network, conversions |
| `/wallets` | Custody and watch-only wallets, network status |
| `/transactions`, `/transactions/[id]` | List and full lifecycle trace with approvals |
| `/treasury` | Liquidity by asset, committed outflows, exceptions |
| `/compliance` | KYB, owners, source of funds, counterparties; staff review queue |
| `/reports` | Exports and audit verification |
| `/settings` | Members and their approval, single sign-on, software access, integrations |
| `/login`, `/invite`, `/recover` | Sign-in with mandatory MFA enrolment; one-time invitation and recovery links |

The access token stays in memory and the refresh token in an `HttpOnly` cookie. Every figure carries its
source and age; a missing figure says why it is missing and is never shown as zero.

## 6. Third-party integration requirements

| Port | Adapter | Needs from you | Notes |
|---|---|---|---|
| Banking, SWIFT, cross-border | Modern Treasury | Organization ID, API key, connected bank | Banks reach SWIFT through their own membership; the platform never touches the network directly |
| Custody and signing | Fireblocks | API key, RSA signing key, vault accounts, policy | MPC and hardware isolation live at the custodian; the platform holds no blockchain private key |
| Sanctions and PEP | OpenSanctions | API key and commercial licence | Chain-analytics provider (e.g. Chainalysis, TRM) still required for wallet exposure |
| Chain nodes | Ethereum, Polygon, BNB via JSON-RPC; Bitcoin via Esplora; Solana RPC | Endpoint URLs, ideally two vendors | Read only; confirms custodian claims independently |
| Rates | Coinbase public rates | none | Valuation and threshold tests only, never execution prices |
| Conversion | *None yet* | Contract with an authorised provider | Port exists and fails closed |
| Investment custodian | *None yet* | Contract with the custodian or prime broker | No common API exists; one adapter per custodian |
| Identity verification | *None yet* | Vendor choice (Persona, Sumsub, ...) | Staff review documents manually until then |

## 7. Security architecture

- **Authentication**: argon2id passwords; mandatory TOTP with replay protection; 15-minute JWT bound to a
  server-side session; rotating refresh tokens where reuse revokes the whole session family.
- **Step-up**: each approval and each compliance decision needs a fresh TOTP code.
- **Recovery**: one platform compliance officer asks, with a TOTP code and a written identity check, and a second one approves.
  Neither can do it for themselves. The link works once, for one hour, replaces password and authenticator and ends every session. The account can then
  only read for 24 hours, enforced in the guard for every route, while the whole institution sees a notice. Institution
  administrators cannot issue one, because they could take over an approver.
- **New members**: an administrator proposes; another administrator or an approver confirms every role except auditor. Nothing
  exists for that person until then. A database constraint refuses one person in both parts. Platform staff decide only
  while an institution has nobody else who can.
- **Single sign-on**: OpenID Connect with PKCE, state and nonce, per institution. It replaces the password, never the TOTP code,
  matches people inside that institution only, and cannot enrol an authenticator. Issuers come from an operator's list.
- **Software clients**: OAuth 2.0 client credentials, read-only scopes, refused on every method but GET, checked on each request
  so that revoking works at once.
- **Authorization**: role permissions checked on every route, denied by default. Platform staff and
  institution users are separate populations; an institution can never clear its own hold.
- **Multi-party control**: approvals required rise with value (default 1, then 2 from USD 100,000) and
  exclude the initiator. The custodian's own policy engine is a second, independent gate.
- **Secrets**: environment only, supplied by the cloud secret manager. MFA secrets are encrypted with
  AES-256-GCM and bound to the user ID. Production should put the master key in KMS or an HSM.
- **Keys**: no private key is generated, stored or logged. Signing is the custodian's job.
- **Transport and platform**: TLS at the edge, HSTS, strict headers, per-route rate limits, log redaction.
- **Environment separation**: each deployment is `sandbox` or `production`. Adapters verify that the
  provider's own environment matches, and mainnet nodes are refused in sandbox.

| Threat | Control |
|---|---|
| Stolen session initiates a payment | Second person, with their own TOTP, must approve |
| Insider edits history | Append-only triggers; hash chain; external anchoring on roadmap |
| Double payment on retry | Client idempotency key; provider idempotency key; no blind retry |
| Address swap after approval | Destination is snapshotted on the transaction and re-checked before submission |
| Compromised custodian response | On-chain confirmation from an independent node |
| Cross-tenant access | Organization scope from token only; end-to-end tests |

## 8. Compliance architecture

Checks run in order and every result is stored, including provider reference and time:

1. **Organization**: business verification approved, not suspended.
2. **Account**: verified at the provider, same environment.
3. **Source of funds**: approved, unexpired declaration for the account.
4. **Balance**: fresh provider balance covers amount plus outflows already committed.
5. **Jurisdiction**: prohibited countries block; high-risk countries hold.
6. **Sanctions and PEP**: counterparty screened at initiation. A near-exact sanctions match blocks; weaker matches and PEPs hold for a person to decide.
7. **Monitoring**: reporting threshold, aggregation and structuring within 24 hours, repeated amounts just under the threshold
   over weeks (`PATTERN_WINDOW_DAYS`, `PATTERN_COUNT`), velocity, new counterparty.
8. **Risk score**: weighted sum; at or above the hold limit goes to review.

**Arrivals.** Incoming money cannot be refused, so the threshold, aggregation and structuring rules raise alerts about it in the
same commit that records it. Returned payments and moves between own custody wallets are left out. While a high alert about an
account's arrivals is open, new payments from that account are held and approved ones wait.

**Evidence.** Files for owners and source of funds are encrypted with AES-256-GCM, bound to their record and institution, and
append-only. Only institution administrators, its compliance role and platform compliance can open them. Every opening is audited.

**No evasion features.** There is no splitting, scheduling, delay or routing option anywhere in the
product. Payments just under a threshold are summed over a rolling window and *raise* an alert.

**Confidentiality.** Institution users see only "under compliance review". Alert contents and scores are
visible to platform compliance alone, because disclosing a suspicious activity report is an offence in
many jurisdictions.

**Reporting.** The platform assembles the data and records decisions. Filing with FinCEN or another
authority is done by a named officer outside the system; the platform never claims a filing was made.

## 9. Development roadmap

| Phase | Scope | Exit test |
|---|---|---|
| 1-2 | Architecture, schema, integrity constraints | Constraints proven by tests that try to break them |
| 3 | API, auth, RBAC, audit | Tenancy and role tests pass |
| 4 | Dashboard | Every page works against the live API |
| 5-6 | Banking, custody, chain adapters | Contract tests against documented shapes; then vendor sandbox certification |
| 7 | Compliance engine | Every rule has a pass, hold and block test |
| 8 | Treasury, reconciliation, reports | Ledger ties to provider statements |
| 9 | Penetration test, load test, disaster recovery drill | Independent report closed |
| 10 | Production launch | Licences, contracts and compliance sign-off in place |

Deferred beyond the first build: row-level security, provider webhooks (polling is authoritative today),
Travel Rule messaging, passkeys, and external anchoring of the audit chain.
