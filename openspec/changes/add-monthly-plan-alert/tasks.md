# Tasks

## 1. Ledger: plan and alert records

- [x] 1.1 Add migration `005_plan_and_alerts` in `ledger-store.ts`: `plan_items`, `plan_status`, `plan_dismissed`, `alerts_sent` and `alert_settings`. Verify with a `node-ledger.test.ts` case that an existing ledger migrates with its rows unchanged, and that `npm test` stays green for the Workers tests
- [x] 1.2 Add `LedgerStore` methods to create, edit, remove and list plan items, and to read and write a month's status. Verify with tests that editing or removing an item leaves earlier months' status as recorded

## 2. Schedules and plan items

- [x] 2.1 Add `plan-schedule.ts`: the next date and this month's dates for `monthly` (one or two days, clamped to the month's end) and `biweekly` schedules, in a given time zone. Verify with tests for each scenario under "Paydays can repeat within a month", plus February and a daylight-saving change
- [x] 2.2 Validate plan items: a `card-payment` needs either an existing `card` account or a name and match rule for a card that is not synced, and is the only one for its card. Verify with tests for both refusals and for adding a card that is not synced

## 3. Suggestions

- [x] 3.1 Add `plan-suggest.ts`: recurring merchants and income patterns over the last three full months, each with the rows it came from. Verify with tests for a three-month subscription, a one-off, a bill that varies within 20%, and too little history
- [x] 3.2 Keep dismissed merchants out of later suggestions, list `card` accounts with no payment item, and list cards that are not synced from card payments on the cash account that arrive on no synced card. Verify with tests for all three
- [x] 3.3 Confirm no ledger row or merchant list from this path reaches the model. Verify with a test that fails if `completeChat` is called

## 4. Marking items paid

- [x] 4.1 Add `plan-match.ts`: match transactions to items by merchant and window, one transaction per item, earliest first; sum payments per card per month. Verify with tests for each scenario under "Items are marked paid by matching transactions"
- [x] 4.2 Run matching after each sync and each upload, and never overwrite a manual `paid` or `skipped`. Verify with a test that a manual status survives a sync
- [x] 4.3 Mark a card that is not synced paid from the cash side, never counting a row that also arrives on a synced card, and switch an item to the card side when the owner points it at a newly synced account. Verify with tests for the scenarios "A payment to a card that is not synced" and "A card is linked later"

## 5. The alert's arithmetic

- [x] 5.1 Add `alert.ts` with `buildAlert(inputs, today)` as a pure function returning the text, the private-mode text and the figures behind them. Verify with tests for every scenario under "Cash spoken for", "The horizon is the next payday" and "Card movement this month", using the exact figures in the spec
- [x] 5.2 Add the cannot-be-trusted cases: stale sync, failed connection, missing balance, no plan, a card with no payment. Verify with tests for each scenario under "The alert says when it cannot be trusted"
- [x] 5.3 Show the owner three sample alerts built from invented figures (covered, short, stale) and agree the wording before delivery is built. Verify by the owner's reply
- [x] 5.4 Limit the charged and paid totals to synced cards, name each card left out, and leave the line out when no card is synced. Verify with tests for the scenarios "A card that is not synced" and "No card is synced"

## 6. Delivery and timing

- [x] 6.1 Add `notify.ts`: publish to ntfy at a local address with a bearer token, with title, body, priority and a click link. Fake `fetch` in tests. Verify tests for success, refusal and unreachable, and that the token is in no error or log text
- [x] 6.2 Add the daily send to the server's timer: configured time and zone, record the day before publishing, hourly retry that day only, catch-up at start before 20:00. Verify with a fake clock for each scenario under "One alert each morning" and the "Delivery fails" scenario
- [x] 6.3 Ask for a sync before the morning alert when the last success is over 6 hours old and the allowance permits. Verify with a test that the alert waits for that sync and still sends if it fails

## 7. API

- [x] 7.1 Add the `/api/plan` routes, with the month's totals still due and paid on `GET /api/plan`. Verify with route tests, including that the totals equal the sum of the items and that each route refuses a request with no sign-in
- [x] 7.2 Add `GET /api/alert/preview` (with any leading warning as its own field), `POST /api/alert/test`, and `GET` and `PUT /api/alert/settings` (reporting whether delivery is configured and when the last daily alert was sent). Verify with route tests that a preview sends nothing, a test does not count as the day's alert, and the last-sent time changes only after a daily send
- [x] 7.3 Document the plan, the alert's arithmetic and the routes in `docs/monthly-plan-alert.md`, with one worked example. Verify the example's numbers by running `buildAlert` on them

## 8. ntfy on the server

- [x] 8.1 Check ntfy's current documentation for installing on Ubuntu, `auth-default-access`, users and tokens, `behind-proxy`, and instant delivery to the Android app from a server of your own, and note any difference from design.md decision 8 in the PR. Verify by links to the pages read
- [ ] 8.2 Add an ntfy step to `deploy/setup-vultr.sh`: install from ntfy's own package source, bind to `127.0.0.1`, deny-all, a read user for the phone, a publish-only token for the finance service written to `/etc/finance.env`, a memory cap, and a Caddy block for the hostname. Verify with `shellcheck`, `caddy validate` and `systemd-analyze verify` on the generated files
- [ ] 8.3 Have the step refuse to finish if an unauthenticated request can read the topic. Verify by the step's own check when run on the server
- [ ] 8.4 Add the ntfy and Android phone steps to `deploy/README.md`, including turning battery optimization off for the ntfy app. Verify by following them with the owner

## 9. End to end

- [ ] 9.1 On the server with the owner: add the DNS record for `ntfy.capcourt.app`, run the ntfy step, sign in on the phone, and send a test. Verify the test arrives
- [ ] 9.2 With the owner: review suggestions, confirm the plan, set each card's payment. Verify the preview's cash and due items against the bank's site and the owner's own list
- [ ] 9.3 Leave the daily alert on for three mornings. Verify with the owner that one alert arrived each day at the set time and that its numbers matched the preview

## Workflow follow-up

- The plan screen and alert settings in `financial-agent-ui` are separate work in that repository. Until they exist, the plan is edited through the API.
- Archive this change once the owner has confirmed 9.3.
