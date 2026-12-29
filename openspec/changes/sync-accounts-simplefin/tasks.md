# Tasks

## 1. Prove the data source

- [x] 1.1 With the owner: subscribe to SimpleFIN Bridge, link the banks that will link, and claim a token on the server. Verify that every linked account is listed by the check command. Done 2026-12-29: Fidelity, American Express and Chase are linked. The Best Buy card (locked at its bank) and CareCredit (connector fails) are not, and nothing below waits for them
- [x] 1.2 Fetch 30 days for each account and record in `docs/simplefin-notes.md`, with amounts and descriptions removed: which fields each bank fills, the sign of each card's balance, how a card payment and a refund read, and how far back history goes. Verify the notes cover every linked institution and say which are not linked
- [x] 1.3 If any bank returns nothing usable, stop and report to the owner before building further. Verify by the notes from 1.2. Reported 2026-12-29; the owner chose to go on with the two cards unlinked
- [x] 1.4 With the owner: settle which of `balance` and `available-balance` is the cash account's spendable cash, by comparing the share the check command prints with the cash shown on the bank's site. Record the answer in `docs/simplefin-notes.md`. Verify by the owner's confirmation

## 2. Ledger: accounts, balances, sync runs

- [x] 2.1 Add migration `004_accounts_and_sync` in `ledger-store.ts`: `accounts`, `balances`, `sync_runs`, and `account_id` and `source_id` on `transactions` with a unique index on the pair. Verify with a `node-ledger.test.ts` case that an existing ledger migrates with its rows unchanged
- [x] 2.2 Add `LedgerStore` methods to list accounts, set a role and the owed-sign flag, append synced rows for one account with its balance in one transaction, and record a sync run. Verify with tests for: a repeated transaction id stored once, two look-alike transactions both kept, and a failed write leaving the account untouched
- [x] 2.3 Store nothing for an account with no role or the role `ignored`. Verify with a test that such an account's rows and balance are refused
- [x] 2.4 Confirm the specs in `test/` still pass with migration 004 (the Worker and its Durable Object were removed after this plan was written). Verify `npm test` is green

## 3. The SimpleFIN module

- [x] 3.1 Add `simplefin.ts`: claim a setup token, and fetch accounts for a window, reading `errlist` and the older `errors`. Fake `fetch` in tests. Verify tests for a normal reply, `con.auth`, `act.missingdata`, 402 and 403
- [x] 3.2 Build requests from the Access URL's parts so the URL itself is never logged or thrown. Verify with a test that a failed request's error and log text contain no part of the credential
- [x] 3.3 Turn a SimpleFIN transaction into a ledger row (`Date`, `Description`, `Amount`, `Account`) under the account's saved layout, skipping pending ones. Verify with a test that the row reads the same through `toViews` as an equivalent CSV row

## 4. Running a sync

- [x] 4.1 Add the sync run: window from the last success minus 5 days, per-account writes, skipped accounts recorded, new accounts listed without storing. Verify with tests for each scenario under "A failed sync changes nothing it did not finish" and "Account roles"
- [x] 4.2 Add the first fetch for a newly enabled account, in 90-day windows back to 12 months, recording the earliest synced date. Verify with a test that it stops at an empty window and at 12 months
- [x] 4.3 Categorize new synced rows through the existing rules-then-model path. Verify with a test using `setCompleteChatForTests` that only merchant names reach the model
- [x] 4.4 Add the in-process schedule: every 6 hours at a saved random minute, a catch-up at start, one sync at a time, and a daily request count. Verify with a fake clock that 24 hours produce 4 runs and that a second concurrent run is refused
- [x] 4.5 Do nothing when `SIMPLEFIN_ACCESS_URL` is unset. Verify with a test that no request is made. Saying so in the status belongs to the status route in 6.1

## 5. Rules for card accounts

- [x] 5.1 Categorize a payment arriving on a card as `credit-cards`, by the wording every card checked uses (`PAYMENT - THANK`), and only for a credit; keep merchant credits as refunds. Bump `CATEGORY_RULES_VERSION`. Verify with tests for both scenarios under "Card payments are not spending". As built, the rule reads the wording and does not need the account role, so a later re-read of stored rows gives the same answer
- [x] 5.2 Record the amount owed as positive using the per-account flag, defaulting to "negative means owed". Verify with a test for a card that reports owed as negative and one that reports it as positive
- [x] 5.3 Make `PURCHASE INTO CORE ACCOUNT` and `REDEMPTION FROM CORE ACCOUNT` rows `transfers`, before any synced row is categorized, and bump `CATEGORY_RULES_VERSION`. Verify with tests that neither counts as spending, income or a deposit, that neither reaches the model, and that a dividend or interest row naming the same sweep bank is still income
- [x] 5.4 Record a `cash` account's spendable cash using the per-account choice from 1.4. Verify with a test for an account whose balance includes securities

## 6. API

- [ ] 6.1 Add `GET /api/accounts` (including whether each account has stored transactions), `PUT /api/accounts/:id`, `GET /api/sync` and `POST /api/sync` behind the Access check. Verify with route tests, including that no response contains the credential and that all four refuse a request with no sign-in
- [ ] 6.2 Add the overlap warning to `POST /api/upload`. Verify with tests for a file wholly before the earliest synced date and one that overlaps it
- [ ] 6.3 Document the routes and the sync status values in `docs/account-sync.md`. Verify each documented example against a running local server

## 7. Server setup

- [ ] 7.1 Add `finance-simplefin-claim` to `deploy/setup-vultr.sh`: read the token without echo, claim it, write `SIMPLEFIN_ACCESS_URL` to `/etc/finance.env`, restart, print neither. Verify with `shellcheck`, and by running it on the server with the owner
- [ ] 7.2 Add the SimpleFIN steps to `deploy/README.md`: subscribing, linking banks, claiming, setting roles, disabling the token. Verify the steps by following them on the server

## 8. End to end

- [ ] 8.1 On the server: give each account its role, let the first fetch finish, and compare each account's transaction count and balance with the bank's own site for one month. Verify with the owner that they agree
- [ ] 8.2 Confirm a card payment made in that month appears on both accounts and in neither spending nor income in `GET /api/report`. Verify with the owner

## Workflow follow-up

- The accounts screen and sync status in `financial-agent-ui` are separate work in that repository. Until they exist, roles are set through the API.
- Archive this change once the owner has confirmed 8.1 and 8.2.
