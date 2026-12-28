# Proposal

## Why

Statements reach the app only when Duane downloads a CSV from each bank and uploads it by hand, so the ledger is always behind and has no current balance at all. Spending also happens on cards at four other institutions, which the Fidelity export shows only as a monthly payment. A daily picture of cash and spending needs the data to arrive by itself, from every account.

## What Changes

- The hosted server fetches accounts, balances and posted transactions through SimpleFIN Bridge, a paid read-only aggregator ($15 a year), on a schedule and on request.
- Synced transactions go into the same ledger the CSV upload fills, so categories, reports and questions cover them with no change to how those read.
- Each synced account gets a role chosen by the owner: `cash`, `card`, or `ignored`. Nothing from an account is stored until it has a role.
- A balance is recorded for each account at every sync.
- Card purchases count as spending when they post. A payment to a card is not spending on either side of it.
- The app reports the state of the sync: when it last worked, and which bank connection needs attention.
- CSV upload stays, as the way to add history from before an account's first sync and for accounts SimpleFIN cannot reach.
- The SimpleFIN access credential is claimed and kept on the server only. It is never sent to the browser, written to the ledger, or logged.

Not in this change: PayPal (SimpleFIN does not support it; it shows only as transfers in the Fidelity account), the daily alert and monthly plan (`add-monthly-plan-alert`), and the screens in `financial-agent-ui`.

## Capabilities

### New Capabilities
- `account-sync`: fetching accounts, balances and transactions from an aggregator into the ledger, the role each account plays, and reporting the state of that sync.

### Modified Capabilities

None. `openspec/specs/` is empty: no capability has been written down yet.

## Impact

- **Depends on** the hosted Node server from PR 29 (`feat/vultr-hosting`): the SQLite ledger, `ledger-store.ts`, and `/etc/finance.env`. This change is for that server only. The Cloudflare Worker does not sync.
- **Ledger:** a new migration adds accounts, balances and sync runs, and marks which rows came from which account.
- **API:** new routes under `/api/accounts` and `/api/sync`. `POST /api/upload` gains a warning when a file overlaps synced dates.
- **Rules:** a payment received on a card account is categorized as `credit-cards`. `CATEGORY_RULES_VERSION` bumps.
- **New outside service:** SimpleFIN Bridge, and MX behind it. Bank sign-ins are typed on their pages, never into this app.
- **Server setup:** `deploy/setup-vultr.sh` gains a command to claim the SimpleFIN token, and one more line in `/etc/finance.env`.
- **UI:** `financial-agent-ui` needs an accounts screen and a sync status. That is separate work in that repository.
