# Connect the Modern Treasury sandbox

Run against the real sandbox on 25 December 2026: balances, a successful wire, a returned wire, a failed wire and duplicate
protection all behaved as expected, through the command-line tool and through the platform's own approval flow.

## 1. Get access

1. Create a login at <https://app.moderntreasury.com/sign_up> (the "Start building" button on their site). Their pages do not say
   whether approval is needed; if it is, use <https://www.moderntreasury.com/talk-to-us>.
2. Copy the organization ID and the **sandbox** API key from <https://app.moderntreasury.com/developers/api_keys>. The page
   shows live keys too. Sandbox keys start with `test-`, live keys with `live-`; both use the same address.
3. In the dashboard, switch to sandbox and open an internal account.
4. Create a test counterparty with routing number `121141822` and one of these account numbers:

| Account number | Result |
|---|---|
| `123456789` | Payment succeeds |
| `10201` | Wire is returned |
| `111111110` | Payment fails |

## 2. Configure

Run `npm run bank:setup` and answer three questions, or fill these in `apps/api/.env` yourself. Never put them in chat, email
or a commit.

```
MODERN_TREASURY_ORG_ID=
MODERN_TREASURY_API_KEY=
MODERN_TREASURY_TIMEZONE=America/New_York
```

The time zone is the bank's. Reports carry local time without a zone, and a wrong zone can make an old balance look new.

## 3. Prove the connection

```
npm run bank                                     # reads only: key, mode, accounts, balances
npm run bank pay <account id> <payee id>         # one test payment of 1.00, sandbox only
```

`pay` sends the same payment twice to prove that only one is created, then follows it to its final state. The payee ID is the
ID of the counterparty's *external account*, not of the counterparty. Repeat it for each account number above; expect
`SETTLED`, `RETURNED` and `FAILED`.

## 4. Use it in the platform

1. Assign the account to an institution. Its ID is under Settings.

   ```
   npm run bank assign <account id> <institution id>
   ```

   An account that already has an owner is refused.
2. Restart the API, link the account under Banking, and add the payee under its external account ID.
3. Payments need a balance report with an available balance. The sandbox creates one by itself. A new account holds 0.00; an ACH
   debit from the success payee funds it within seconds.

## What the sandbox showed

- Report times are New York time. Confirm the zone again with the live bank.
- Payees worked with name, US address, routing number and account number.
- A payment can be `completed` **and** `reconciled` and still be returned afterwards. The platform therefore keeps checking
  finished bank payments for returns, every 15 minutes for 30 days, and moves a returned one to "Needs review".
- Stablecoin accounts appear in the same list. They are refused as bank accounts, because their amounts use six decimals.

Not tested: EUR, international wires, linking an account through the Banking page, and wires on a live bank.

## Before live use

- Do not let anyone redraft a failed payment in the Modern Treasury dashboard. The platform would already show it as failed,
  and the redraft would move money outside its checks and approvals.
- Restrict who can edit `organization_id` in account metadata: it decides which institution owns the account.
