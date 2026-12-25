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
exactly **one** proxy hop for client IPs, so put exactly one in front of it.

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

Alert on: any `NEEDS_REVIEW` transaction; `AUTHORIZED` older than 10 minutes; `SUBMITTED` older than 48 hours; audit
verification failing; `auth.refresh_reuse_detected` or `auth.locked` spikes; provider errors in the worker log.

## When something goes wrong

- **Outcome unknown.** The worker looks the transaction up at the provider by our ID. If the provider confirms it was
  never received, close it under Compliance, Needs review. Never start a replacement before that.
- **Payment returned after settlement.** It appears under Compliance, Needs review. "Close as returned" asks the bank first and
  works only once the bank reports the return as reconciled. It reverses the ledger and frees the amount; it never resends.
- **Audit chain broken.** Stop writes, snapshot the database, and compare with the last good backup.
- **Suspected key leak.** Freeze at the custodian and bank first, then suspend the institution, then rotate.

Record the chain's `head` hash from `/api/v1/audit/verify` in a separate system daily. The chain proves internal
consistency; only an outside copy proves that nobody rewrote all of it.

## When someone is locked out

1. Call the person on a number already on file. Do not trust contact details in the request.
2. In Compliance, Account recovery, create a link and record how you checked their identity.
3. Give them the link directly. They choose a password, sign in and set up a new authenticator.
4. For 24 hours the account can only view. If it approves payments, another approver must cover that time.

If the institution did not expect the recovery, its administrator disables the member in Settings at once.

If the only compliance officer is locked out, someone with server access runs, from the repository root:

```
npm run staff:recover -w @treasury/api -- --email officer@example.com
```

This works for platform staff only and is written to the audit log. Keep two compliance officers so it is rarely needed.
