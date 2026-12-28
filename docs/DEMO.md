# Demo

A copy of the product with an invented company, for showing to possible customers. The screens, checks, approvals, ledger and
audit trail are the real product. The bank, custodian, blockchain, sanctions screening and exchange rates are simulated.

```
npm run demo
```

It is ready in under a minute and prints two addresses:

- `http://localhost:4101`: sign-ins, live codes and a ten-minute tour, for the presenter only
- `http://localhost:3100`: the product, to show

Both answer only on this computer. Stop it with Ctrl+C. Every start begins again with fresh data in a separate database,
`treasury_demo`, so do not keep anything in it.

## What to tell the audience

- The figures and companies are invented, and no payment reaches a real bank or blockchain. A yellow bar says so on every page.
- The product is not ready for real money yet. See [Status](STATUS.md).
- Conversions and investments are not connected, so their buttons are off or refused.

## Good to know

- Each person's code works once and changes every 30 seconds. Wait for the next one between signing in and approving.
- To show a transfer between the company's own wallets: Wallets, New withdrawal, then "Your wallet: Reserve vault".
- A simulated payment settles after about 15 seconds and is matched to the statement after about 30.
- Try three payments of USD 4,000: together they pass the USD 10,000 threshold, so the platform holds the third as possible splitting.
- More than ten payments in an hour are held for review too. Restart the demo to begin again.

## How it stays apart from the product

The simulated providers are in `apps/api/demo`, which no product build includes. The demo refuses to start on any database but
its own, and receives none of the settings in `apps/api/.env`, so it cannot use a real provider key.
