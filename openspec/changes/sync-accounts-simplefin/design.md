# Design

## Context

See proposal.md for why. What shapes the approach:

- The hosted Node server (PR 29) is one process with one SQLite ledger, run by systemd as the `finance` user, with its secrets in `/etc/finance.env` (root only). All ledger rules are in `ledger-store.ts`.
- A ledger row today is a CSV row: a `payload` of header to text, plus the layout of the upload it came in (which column is the date, the text, the amount, and whether amounts are signed). Categorizing, reports and questions all read rows through that layout.
- SimpleFIN (protocol 2.0.0-draft, as read on 2026-12-27):
  - A one-time setup token is claimed with a single `POST`, which returns an Access URL with Basic Auth credentials in it.
  - `GET {access}/accounts?version=2` takes `start-date` and `end-date` (Unix seconds, end exclusive), `pending=1`, `account=`, and `balances-only=1`.
  - It returns `errlist`, `connections` and `accounts`. An account has `id`, `name`, `conn_id`, `currency`, `balance` and `available-balance` (numeric strings), `balance-date`, and `transactions`. A transaction has `id` (unique within its account), `posted`, `amount` (numeric string, positive is money into the account), `description`, optional `transacted_at` and `pending`.
  - Errors carry a code: `con.auth` for a bank sign-in that failed, `act.failed` and `act.missingdata` for one account. HTTP 403 means access was revoked, 402 payment required.
  - The Bridge asks for 24 requests a day or fewer, at most 90 days per request, a random minute for scheduled fetches, and about 5 days of overlap between windows. It says data updates about daily and that history length varies by bank.
- SimpleFIN gives no account type, no minimum payment and no due date, and does not say how a card's balance is signed.

## Goals / Non-Goals

**Goals:**
- Synced rows read exactly like uploaded rows, so nothing downstream of the ledger changes.
- One writer to the database.
- The aggregator sits behind one small module, so another source (Plaid, parsed bank emails) can replace it without touching the ledger.

**Non-Goals:**
- Sync on the Cloudflare Worker. The Worker is being retired; its routes answer that sync is not available.
- Pending transactions in the ledger.
- Removing a CSV row because a synced row matches it.
- Investment positions, or any account other than cash and cards.

## Decisions

**1. A synced transaction is stored as a row with a fixed layout.**
Each becomes a payload of `Date`, `Description`, `Amount` and `Account`, with a signed amount, under one saved layout per account (an `uploads` row made when the account gets its role). Rules, reports and questions already read rows through a layout, so they need no change.
*Instead of* a second transactions table with typed columns: that would mean a second read path through `toViews`, `toSpendEvents` and the question code for no gain today.

**2. Sync dedupes on the bank's own id, not on the text key.**
`transactions` gains `account_id` and `source_id`, unique together. A synced row is new only if that pair is not stored. The existing `dedupe_key` is still filled in, but plays no part in sync.
*Instead of* the date, text and amount key that uploads use: two real charges that look the same would need the copy-counting uploads do, and the bank's id makes that unnecessary.

**3. Uploads and sync are not deduped against each other. The upload warns.**
A CSV export and the aggregator describe one charge with different text, so no key matches them reliably. Each account records its earliest synced date, and an upload reports how many of its rows are dated on or after the earliest of those.
*Instead of* matching on date and amount alone: it would drop real charges, such as two $5.00 coffees in one day.

**4. Accounts are opt-in, with a role the owner sets.**
SimpleFIN has no account type, and a Fidelity login returns brokerage and retirement accounts too. A new account is listed and nothing of it is stored until it is `cash` or `card`. Setting a role stores nothing by itself; the next sync does the first fetch.

**5. The sync runs inside the server, on a timer.**
Every 6 hours, at a minute chosen once at random and saved, the server runs a sync. That is 4 requests a day against an allowance of 24. A sync is also run at start if the last success is more than 6 hours old. One process means one writer and no second service to install.
*Instead of* a systemd timer running a script: a second process would write the same database and need its own copy of the model and Access settings.

**6. Windows.**
A normal sync asks for the period from the last successful sync minus 5 days to now, in one request. The first fetch for an account walks back in 90-day windows until a window returns nothing or 12 months is reached, one account at a time, using the per-account allowance.

**7. Posted transactions only.**
`pending=1` is not sent. A pending transaction's id and amount can change when it posts. Balances from the bank already include what is pending.

**8. A balance is stored at each sync, as the bank reported it and as an amount owed.**
`balances` holds account, `balance`, `available`, `balance_date` and the time fetched. Because the sign for cards is not specified, each `card` account has a flag for whether owed is the reported balance or its negative. It is set when the account gets its role, from the sign of the first balance, and the owner can flip it. Tasks include checking it against each real card.

**9. A payment arriving on a card is `credit-cards`.**
A positive row on a `card` account whose text reads as a payment is categorized `credit-cards`, the category that already keeps the cash side out of spending. A positive row from a merchant stays a refund. The role of the row's account is passed to the rules, which is the one place the rules learn where a row came from.

**10. The credential is an environment setting, claimed by a root command.**
`SIMPLEFIN_ACCESS_URL` lives in `/etc/finance.env`. `finance-simplefin-claim`, installed by the setup script, asks for the setup token on the terminal without echoing it, claims it, writes the Access URL into that file and restarts the service. It prints neither.
*Instead of* a claim form in the UI and the credential in the database: the nightly database copies would then hold a credential that reads every account, and the token would pass through the browser.
The fetch module builds the request from the URL's parts and never logs the URL. An error is logged as its code and SimpleFIN's own message.

**11. Failure is per account.**
`errlist` entries are saved with the sync run. An account named by `act.failed` or `act.missingdata` is skipped and keeps what it had. `con.auth` skips that connection's accounts. A 402 or 403 fails the run and changes nothing. Each account's rows and balance are written in one transaction.

**12. Routes.**
`GET /api/accounts` lists accounts with role, latest balance, earliest synced date, and whether any transactions are stored for the account (the app warns before one with stored rows is set to `ignored`). `PUT /api/accounts/:id` sets the role and the owed-sign flag. `GET /api/sync` gives the status. `POST /api/sync` runs one. All sit behind the same Access check as the rest of `/api`.

## Risks / Trade-offs

- [A listed bank may not return usable data: Fidelity, American Express, Best Buy by Citibank, Chase and CareCredit are listed, none is tried] → The first task links every account and records what comes back, before anything else is built on it.
- [A third party holds read access to every account, and SimpleFIN reported a data exposure in May 2026 caused by MX] → Access is read-only, the owner can disable the token at SimpleFIN at any time, and the source is one module that can be replaced.
- [Uploading a statement that overlaps synced dates doubles those charges] → The upload warns with a count. The ledger starts empty on the new server, so the normal path is sync first, then older history by CSV.
- [Bank connections stop working until the owner signs in again] → The status names the bank. `add-monthly-plan-alert` puts stale data in the daily message.
- [The Bridge's guide still describes the deprecated `errors` array] → Read both `errlist` and `errors`.
- [The card balance sign is unspecified] → Decision 8, with a check per card.
- [A sync bumps the statement version, which drops the saved follow-up question] → Same as an upload today. Only a sync that adds rows bumps it.

## Migration Plan

1. PR 29 is merged and the server is set up, with its ledger empty.
2. The owner subscribes to SimpleFIN Bridge and links the banks on its site.
3. Deploy this change. Migration `004_accounts_and_sync` adds the tables and columns and changes no existing row.
4. On the server, run `finance-simplefin-claim` with the setup token.
5. Give each account a role. The next sync brings its history.
6. Upload CSVs only for dates before each account's earliest synced date.

Rollback: remove `SIMPLEFIN_ACCESS_URL` and restart. Sync stops, synced rows stay, and upload works as before. Disable the token at SimpleFIN to end its access.

## Open Questions

- How many months of history each bank returns. The first fetch stops by itself when a window is empty, so this needs no decision.
