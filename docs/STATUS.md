# Status

Updated 29 December 2026. **Not ready for real money.** The core is built and tested, but no banking, custody or
screening contract is connected, and nothing has had an independent security review.

## Built

| Area | State |
|---|---|
| Accounts, roles, mandatory MFA, sessions | Working, tested |
| Account recovery (lost password or authenticator) | Working, tested. One officer asks, a second approves, then the account is view-only for 24 hours |
| New members | Working, tested. Every role except auditor needs a second person's approval; platform staff decide only while the institution has nobody else who can |
| Incoming deposits | Working. Bank arrivals and returns read from the real Modern Treasury sandbox; token and BTC arrivals read from Sepolia, Polygon Amoy, Bitcoin testnet4 and Solana devnet on 25 December 2026. Native SOL and BNB Chain tokens are tested with a stand-in only |
| Software access (OAuth 2.0 client credentials) | Working, tested. Read only |
| Metrics, alert emails, Prometheus rules | Working, tested. The rules file has not been loaded into a real Prometheus |
| Institution onboarding, owners, KYB decisions | Working, tested. PDF, PNG and JPEG files up to 8 MB can be attached to owners and source-of-funds declarations, encrypted in the database. Files are not virus-scanned, and a decision does not require one |
| Transaction lifecycle, approvals, idempotency | Working, tested including races, lost responses and refusals |
| Compliance rules, holds, alerts, source of funds | Working, tested. Policy values are placeholders. Arrivals raise alerts too, and splitting is looked for over 30 days. Payments approved before such an alert wait until it is cleared |
| Ledger, settlement, reconciliation, exceptions | Working, tested with provider stand-ins |
| Transfers between own wallets | Test networks only; refused in production until the security review. Between verified custody wallets of one institution on one network, with every check and approval. Tested with stand-ins and in the demo, never against Fireblocks |
| Returned payments | Working, proven in the Modern Treasury sandbox: noticed after settlement, closed by staff, ledger reversed. Returns with a fee deducted are tested with a stand-in only |
| CI workflow | Passed on GitHub on 27 December 2026: tests with Redis, builds, dependency audit, secret scan, images |
| Audit chain, append-only tables | Working; tests try to break them |
| Ethereum, Polygon, BNB, Bitcoin, Solana reads | Node status verified on live test networks; balances verified on Sepolia. Transfer checks verified against real test-network transactions: ETH, POL, USDC (Ethereum, Polygon, Solana) and BTC. Native SOL is tested with a stand-in only; BNB transfers use the Ethereum code but were not checked on their own network |
| Several API servers sharing Redis | Rate limits, live updates, outage and recovery tested against Memurai (Redis 7.2 compatible). Requests are refused while Redis is down |
| Dashboard, all ten sections | Working |
| Demo with an invented company | Working, tested, see [DEMO.md](DEMO.md). Its providers are simulated, so it proves nothing about real ones |

## Built but not proven

| Item | Why |
|---|---|
| Modern Treasury adapter | USD wires proven in its real sandbox on 25 December 2026, see [MODERN_TREASURY.md](MODERN_TREASURY.md). EUR, international wires and live mode are untested |
| Fireblocks adapter | Written from its documentation and tested against a local server. Never run against its sandbox. Wallet creation and the vault `customerRefId` field were not confirmed in the pages read |
| OpenSanctions adapter | Same. Whether wallet addresses are matched was not confirmed |
| Docker images, compose file | Both images build in CI (27 December 2026). Neither they nor the compose file have been started |
| Single sign-on (OpenID Connect) | Tested against a local identity provider that signs real tokens. Never run against Microsoft, Google or Okta |
| Email | Tested against a local mail server. Never sent through a real one |
| Web development server | Page changes stalled in one session until the server was restarted; not reproduced since. Possibly the idle-connection fault below |

**Fixed on 25 December 2026: requests lost after a pause.** The API closed idle connections after 6 seconds, sooner than
the web server in front of it expected, so the next request (a sign-in, for example) could hang for 30 seconds and fail.
Idle connections now stay open for 75 seconds on both servers. A load balancer in front must use a shorter idle time.

## Not built

- **Conversions and investment redemptions.** The full lifecycle exists, but there is no provider adapter, so both are
  refused. Each needs a signed provider first.
- Automated identity document checks; staff review by hand. Needs a vendor.
- Blockchain analytics (wallet exposure). Needed before any real withdrawal. Needs a vendor.
- Travel Rule messaging. Needs a vendor.
- Listing incoming ETH, POL and BNB one by one. They show in the balance; standard nodes cannot list them.
- Software clients that change anything. They can only read, on purpose: payments need two people with authenticators.
- Provider webhooks. The worker polls, which is slower but authoritative.
- Virus scanning of uploaded files, row-level security, KMS or HSM master key, automatic external anchoring of the audit chain (the daily
  email carries the last hash).
- Smart contract calls beyond reading token balances and transfers.

## Before production

1. Legal: operating entity, licences, and a compliance officer who owns the policy values.
2. Signed providers, each certified in its sandbox with the adapter's documented assumptions checked.
3. Independent penetration test and code review of `transactions/`, `auth/` and the migrations.
4. Restore drill, load test, incident runbooks, on-call.
