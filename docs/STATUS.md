# Status

Updated 25 December 2026. **Not ready for real money.** The core is built and tested, but no banking, custody or
screening contract is connected, and nothing has had an independent security review.

## Built

| Area | State |
|---|---|
| Accounts, roles, mandatory MFA, sessions | Working, tested |
| Account recovery (lost password or authenticator) | Working, tested. Staff issue a one-time link, then the account is view-only for 24 hours |
| Institution onboarding, owners, KYB decisions | Working. Documents are references only; there is no file storage |
| Transaction lifecycle, approvals, idempotency | Working, tested including races, lost responses and refusals |
| Compliance rules, holds, alerts, source of funds | Working, tested. Policy values are placeholders |
| Ledger, settlement, reconciliation, exceptions | Working, tested with provider stand-ins |
| Returned payments | Working, proven in the Modern Treasury sandbox: noticed after settlement, closed by staff, ledger reversed. Returns with a fee deducted are tested with a stand-in only |
| Audit chain, append-only tables | Working; tests try to break them |
| Ethereum, Polygon, BNB, Bitcoin, Solana reads | Node status verified on live test networks; balances verified on Sepolia. Transfer checks verified against real test-network transactions: ETH, POL, USDC (Ethereum, Polygon, Solana) and BTC. Native SOL is tested with a stand-in only; BNB transfers use the Ethereum code but were not checked on their own network |
| Several API servers sharing Redis | Rate limits, live updates, outage and recovery tested against Memurai (Redis 7.2 compatible). Requests are refused while Redis is down |
| Dashboard, all ten sections | Working |

## Built but not proven

| Item | Why |
|---|---|
| Modern Treasury adapter | USD wires proven in its real sandbox on 25 December 2026, see [MODERN_TREASURY.md](MODERN_TREASURY.md). EUR, international wires and live mode are untested |
| Fireblocks adapter | Written from its documentation and tested against a local server. Never run against its sandbox. Wallet creation and the vault `customerRefId` field were not confirmed in the pages read |
| OpenSanctions adapter | Same. Whether wallet addresses are matched was not confirmed |
| Docker images, compose file, CI workflow | Not run: Docker was not available |
| Web development server | Page changes stalled in one session until the server was restarted; not reproduced since, cause unknown. Never seen in the production build |

## Not built

- **Conversions and investment redemptions.** The full lifecycle exists, but there is no provider adapter, so both are
  refused. Each needs a signed provider first.
- Automated identity document checks; staff review by hand.
- Blockchain analytics (wallet exposure). Needed before any real withdrawal.
- Travel Rule messaging.
- Deposit matching. Incoming money shows in balances but is not itemised as transactions.
- Single sign-on (OAuth 2.0 / OIDC) and machine access for API clients.
- Email. Invitation and recovery links are shown once to whoever creates them, who must pass them on securely. Nobody is
  emailed when an account is recovered; colleagues see a notice when they sign in.
- A second staff approval for recoveries. One compliance officer can issue a link alone; the controls are the audit entry,
  the notice and the 24-hour view-only period. Recovery of a staff account shows in the staff audit log, with no notice.
- A check on new members. An institution administrator can invite any treasurer or approver without a second person agreeing.
- Provider webhooks. The worker polls, which is slower but authoritative.
- Row-level security, KMS or HSM master key, external anchoring of the audit chain.
- Smart contract calls beyond reading token balances and transfers.
- Metrics endpoint and alert rules. Logs are structured JSON.

## Before production

1. Legal: operating entity, licences, and a compliance officer who owns the policy values.
2. Signed providers, each certified in its sandbox with the adapter's documented assumptions checked.
3. Independent penetration test and code review of `transactions/`, `auth/` and the migrations.
4. Restore drill, load test, incident runbooks, on-call.
