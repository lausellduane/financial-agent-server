# Proposal

## Why

Knowing what was spent last month does not stop Duane from running short this month. With balances and transactions arriving by themselves (`sync-accounts-simplefin`), the app can say each morning whether the cash in the Fidelity account covers the bills, subscriptions and card payments still due before the next paycheck, and whether the cards are growing or shrinking.

## What Changes

- A **monthly plan**: one list of what goes out and comes in every month. Bills, subscriptions, a fixed payment per card, and paydays.
- The app **suggests** plan items from the ledger's history. Only items the owner has confirmed are counted. The owner sets each card's payment amount.
- Each confirmed item is marked paid for the month when a matching transaction arrives.
- A card that cannot be linked to the sync can still have its payment in the plan. Its payment is recognized where it leaves the cash account, and the alert says which cards its card line could not include.
- A **daily alert**, once each morning, with two lines:
  - how much of the cash is already spoken for until the next payday, as a percentage and as the amount left free;
  - what has been charged to cards this month against what has been paid to them.
- The alert says so plainly when it cannot be trusted: data is stale, a bank needs a sign-in, or no plan is confirmed yet.
- Delivery is by **ntfy running on the same Vultr server**, so the amounts are not held by a notification company.
- The owner can preview today's alert and send a test.

The owner confirmed both on 2026-12-28: the alert goes out at 8:00 a.m. Eastern, and it includes the second line (charged against paid).

Not in this change: per-category budgets, any advice about what to pay, changing a payment at a bank, and the screens in `financial-agent-ui`.

## Capabilities

### New Capabilities
- `monthly-plan`: the list of recurring bills, subscriptions, card payments and paydays, how items are suggested and confirmed, and how each is marked paid.
- `daily-alert`: the daily calculation of cash spoken for and card movement, when it is sent, what it says when data is missing, and how it reaches the phone.

### Modified Capabilities

None. `account-sync` is used as proposed in `sync-accounts-simplefin`, with no change to its requirements.

## Impact

- **Depends on** `sync-accounts-simplefin`: account roles, balances, synced transactions and the sync status. Nothing here works from CSV uploads alone, because uploads carry no balance.
- **Ledger:** a new migration adds plan items, their monthly status, and a record of alerts sent.
- **API:** new routes under `/api/plan` and `/api/alert`.
- **New service on the server:** ntfy at `ntfy.capcourt.app`, with its own login and a Caddy entry. About 20 MB of memory.
- **Server setup:** `deploy/setup-vultr.sh` gains an ntfy step, and `/etc/finance.env` gains the ntfy address, topic and token.
- **Phone:** the owner's Android phone, with the ntfy app signed in to the owner's server. The app keeps its own connection to that server, so no other service takes part in delivery.
- **UI:** `financial-agent-ui` needs a plan screen. That is separate work in that repository.
