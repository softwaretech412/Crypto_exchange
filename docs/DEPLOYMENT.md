# Deployment

Docker files and CI are provided but have not been run yet (see [STATUS.md](STATUS.md)). Test them in a staging account first.

## Shape

| Unit | Image | Notes |
|---|---|---|
| Web | `infra/web.Dockerfile` | Stateless |
| API | `infra/api.Dockerfile`, target `runtime`, `WORKER_ENABLED=false` | Stateless, two or more |
| Worker | same image, `WORKER_ENABLED=true` | One is enough; several are safe |
| Migration job | same file, target `migrate` | Runs to completion before each release |
| PostgreSQL 19 | managed service | Multi-zone, point-in-time recovery, encrypted, TLS required |
| Redis 8 | managed service | Rate limits and socket fan-out only; no durable data |

Terminate TLS at the load balancer and send `/api/` and `/ws` to the API and everything else to Web. The API trusts
exactly **one** proxy hop for client IPs, so put exactly one in front of it. Set the load balancer's idle timeout below 75
seconds (60 is common): both servers keep idle connections for 75, and the side in front must always close first.
Do not expose `/api/v1/metrics` to the internet.

## Separate environments

Run sandbox and production in different cloud accounts with different databases and keys. `APP_ENV` decides which
networks and provider keys are accepted: a mainnet node or live Modern Treasury key is refused in sandbox, and the
reverse. Fireblocks does not report its environment, so check `FIREBLOCKS_BASE_URL` by hand.

## Secrets

Keep them in the cloud secret manager and inject them at start. Never put them in an image or a repository.

| Name | How to make it | Rotation |
|---|---|---|
| `JWT_SECRET` | 48 random bytes | Any time; signed-in users renew automatically |
| `MASTER_KEY` | 32 random bytes, base64 | Needs re-encryption of MFA secrets; no tool yet. Losing it locks out every user |
| `DATABASE_URL` | Per service | Use a role without table ownership for API and worker |
| `SMTP_URL` | From your mail service, for example `smtp://user:password@smtp.example.com:587`. Encryption is required. Production does not start without it | Per their policy |
| `METRICS_TOKEN` | 32 random bytes, for the monitoring server only | Any time |
| Provider keys | From each provider | Per their policy |

The database role matters: the append-only triggers can be disabled by the table owner. Run migrations as the owner and
the API as a role with only `SELECT`, `INSERT`, `UPDATE`, and `DELETE` on `BeneficialOwner`.

## Release

1. CI green on the commit.
2. Back up, then run the migration job. Migrations must work with the previous release still running.
3. Roll out API and worker, then Web. `/api/v1/health/ready` gates traffic.
4. Check that the audit chain verifies and no transaction is stuck in `SUBMITTING`.

Roll back by redeploying the previous image. Do not roll back a migration; write a new one.

## Watch

Two independent ways, use both:

- **Email.** Set `ALERT_EMAIL`. The worker writes when a problem starts and when it ends: payments that need review, wait too
  long or have no settlement, a silent worker, old balances, copied session tokens, many lockouts, a broken audit chain.
- **Prometheus.** Set `METRICS_TOKEN`, scrape `/api/v1/metrics` with it as bearer token under the job name `treasury`, and load
  [alerts.yml](../infra/prometheus/alerts.yml). Only this one notices when every server is down.

## Email, single sign-on and software access

- Without email, links appear once on screen and must be handed over securely. With email, nobody else ever sees them.
- Single sign-on is set up by each institution under Settings. `OIDC_ISSUER_HOSTS` lists the identity providers you accept;
  add a host only after checking who runs it, because the API connects to it. The authenticator code is always still needed.
- Software access is created by an institution's administrator under Settings. It can only read, expires within a year and
  stops at once when revoked.

## When something goes wrong

- **Outcome unknown.** The worker looks the transaction up at the provider by our ID. If the provider confirms it was
  never received, close it under Compliance, Needs review. Never start a replacement before that.
- **Payment returned after settlement.** It appears under Compliance, Needs review. "Close as returned" asks the bank first and
  works only once the bank reports the return as reconciled. It reverses the ledger and frees the amount; it never resends.
- **Audit chain broken.** Stop writes, snapshot the database, and compare with the last good backup.
- **Suspected key leak.** Freeze at the custodian and bank first, then suspend the institution, then rotate.

The daily audit email carries the chain's last hash; keep those emails outside this system. Without email, record `head` from
`/api/v1/audit/verify` elsewhere every day. The chain proves internal consistency; only an outside copy proves that nobody rewrote all of it.

## When someone is locked out

1. Call the person on a number already on file. Do not trust contact details in the request.
2. In Compliance, Access requests, request the recovery and record how you checked their identity. A second officer approves it.
3. They get the link by email. Without email, the second officer sees it once and gives it to them directly. They choose a password, sign in and set up a new authenticator.
4. For 24 hours the account can only view. If it approves payments, another approver must cover that time.

If the institution did not expect the recovery, its administrator disables the member in Settings at once.

If the only compliance officer is locked out, someone with server access runs, from the repository root:

```
npm run staff:recover -w @treasury/api -- --email officer@example.com
```

This works for platform staff only and is written to the audit log. It needs no second
person, so limit who can reach the server. Keep three compliance officers, so that two remain when one is locked out.
