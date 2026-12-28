# Treasury Platform

Institutional treasury platform connecting bank accounts, custodians and blockchains, with compliance checks,
multi-party approval, a double-entry ledger and a tamper-evident audit trail.

- [Architecture](docs/ARCHITECTURE.md): system, data model, security, compliance, roadmap
- [Status](docs/STATUS.md): what works, what is verified, what is missing
- [Deployment](docs/DEPLOYMENT.md): environments, secrets, operations
- [Demo](docs/DEMO.md): show the product with an invented company, `npm run demo`
- [Modern Treasury](docs/MODERN_TREASURY.md): connect and test the bank sandbox

## Run it locally

Needs Node.js 24.11 or later. Docker is not needed: a real PostgreSQL is run from an npm package. Tested on Windows; on
macOS and Linux, allow the `@embedded-postgres` install script when npm asks, because it links shared libraries.

```
npm install
npm run generate -w @treasury/api
npm run db:start                       # also creates apps/api/.env with random secrets
npm run migrate -w @treasury/api
npm run dev:api                        # http://localhost:4000, API docs at /api/docs
npm run dev:web                        # http://localhost:3000, in a second terminal
```

Create the first platform compliance officer, then open the printed link:

```
npm run staff:create -w @treasury/api -- --email you@example.com --name "Your Name"
```

First steps in the app: register an institution, add an owner who controls the business, submit for verification,
approve it as the compliance officer (use a second browser profile), then invite a treasurer and an approver.
The first of these also needs the compliance officer's approval (Compliance, Access requests), because nobody else in the
institution can confirm it yet. Then create the invitation link under Settings.

## Tests

`npm test` runs unit and end-to-end suites against real PostgreSQL. `npm run check:networks -w @treasury/api` compares
the token registry with live nodes. Provider stand-ins exist only in `apps/api/test`
and, for the demo, in `apps/api/demo`. No product build includes either.
