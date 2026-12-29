# Design

## Context

See proposal.md for why. What shapes the approach:

- `sync-accounts-simplefin` supplies what this needs: accounts with a role (`cash`, `card`), a balance per account at each sync with card balances as an amount owed, synced rows marked with their account, and a sync status with the time of the last success and any failed connection.
- SimpleFIN gives no minimum payment and no due date. The owner pays each card a set amount each month, so that amount and its day come from the owner.
- The ledger already knows merchants and categories: `cleanMerchantName`, and the `bills`, `subscriptions`, `housing`, `insurance`, `income` and `credit-cards` categories.
- The server is one Node process with one SQLite ledger. It already runs a timer for sync.
- The server has 1 core and 2 GB shared with Cap Court, which uses about 900 MB.
- The phone cannot pass a Cloudflare Access sign-in from a notification app.

## Goals / Non-Goals

**Goals:**
- Every number in the alert can be traced to a balance and to named plan items.
- The calculation is a pure function of balances, plan, transactions and a date, so it can be tested without a clock, a network or a phone.
- Wrong or missing data produces an alert that says so, never one that looks normal.

**Non-Goals:**
- Budgets per category, or any forecast beyond the next payday.
- Advice on which card to pay or how much.
- Notifications other than the daily one and the test.
- A fallback delivery channel.

## Decisions

**1. One table of plan items, one of monthly status.**
`plan_items` holds name, kind, amount in cents, schedule, a match rule, and a state of `suggested`, `confirmed` or `dismissed`. A `card-payment` also holds its card: either a synced `card` account, or, for a card that is not synced, no account and a match rule for how its payment reads on the cash account. `plan_status` holds one row per item and month: paid amount, the transaction that paid it, or a manual `paid` or `skipped`. Past months stay as recorded when an item changes.
*Instead of* computing paid status each time from the ledger alone: manual corrections and edits to an item would have nowhere to live.

**2. A schedule is one of three shapes.**
`monthly` with one or two days of the month (a day past the month's end means its last day), or `biweekly` with an anchor date. That covers bills, card payments and the common pay patterns.
*Instead of* a general recurrence rule: nothing here needs one, and it would have to be explained in the UI.

**3. Suggestions come from merchant history, and are never auto-confirmed.**
Over the last three full months, a merchant seen in at least two, with amounts within 20% of each other, in a spending category, becomes a suggested `bill` or `subscription` at the median amount and the usual day. Income rows grouped the same way become a suggested `income` item with its day pattern. Each suggestion keeps the dates and amounts it came from. A dismissed merchant is remembered.
Card payments are not suggested: each `card` account without one is listed for the owner to fill in. Card payments leaving the cash account that arrive on no synced card, seen in at least two of the last three months and grouped by their cleaned text, are listed the same way as cards that are not synced.
*Instead of* asking the model: the rules are checkable and repeatable, and no ledger row goes to the model.

**4. Matching a transaction to an item.**
A `bill`, `subscription` or `income` item matches a transaction with the same cleaned merchant, dated from 7 days before to 10 days after the item's day, that has not already paid another item. The earliest such transaction pays it. A `card-payment` item for a synced card is paid when payments arriving on that card in the calendar month reach its amount. For a card that is not synced, the cash side is used instead: rows leaving a `cash` account, categorized `credit-cards`, whose cleaned text matches the item's rule, summed over the calendar month. A cash-side row that also arrives on a synced card is never counted for a card that is not synced. Matching runs after each sync and each upload.
Amounts are not part of the match for bills, because they vary; the posted amount is recorded.

**5. The alert's arithmetic.**
- *Cash*: the sum over `cash` accounts of the available balance, or the balance when no available balance is given.
- *Next payday*: the earliest date after today in any confirmed income schedule. Today's own payday is skipped unless its pay has already matched.
- *Due*: confirmed outflow items, not paid or skipped this month, whose date is before the next payday. That includes items whose date has passed, flagged overdue. For a part-paid card, the remainder.
- *Spoken for* is due divided by cash, as a whole percentage. *Free* is cash minus due.
- *Charged* is the sum of this month's spending rows on `card` accounts, net of refunds. *Paid* is the sum of payments arriving on them. Both cover synced cards only. A card that is not synced is named in the alert as left out, because its new charges cannot be seen.
All amounts are integer cents, as elsewhere. Dates use the configured time zone.

**6. One function builds the alert, another sends it.**
`buildAlert(inputs, today)` returns the text, the private-mode text, and the list of figures behind it. Preview returns that directly. Sending records the day in `alerts_sent` before publishing, so a crash or a restart cannot send twice; a failed publish is retried hourly for that day only.

**7. Timing lives in the server's existing timer.**
Each minute tick checks whether the configured local time (`08:00`, `America/New_York`, as the owner confirmed) has passed and today is not in `alerts_sent`. A start after the time and before 20:00 sends at once. A sync is requested first if the last success is over 6 hours old and the allowance permits, so the morning numbers are fresh.

**8. ntfy on the same server, with its own name and login.**
- ntfy runs as its own service on `127.0.0.1`, behind Caddy at `ntfy.capcourt.app` (the app itself is at `money.capcourt.app`; the owner chose both names on 2026-12-28). The ntfy name is DNS-only at Cloudflare and has no Access in front, since the phone app cannot use it.
- `auth-default-access` is `deny-all`. One ntfy user for the phone can read the topic. One token for the finance server can only publish to it.
- The finance server publishes over `127.0.0.1`, so an alert never leaves the machine to be sent.
- The owner's phone is Android. For a server of your own, the Android app holds its own connection to it (ntfy calls this instant delivery), so `upstream-base-url` stays unset and nothing passes through ntfy.sh or Google. An iPhone would need that upstream; it is not set up here.
- Memory is capped in the unit, as for the finance service.
*Instead of* ntfy.sh directly or Pushover: the owner chose to keep amounts on the server. *Instead of* push from the Expo app: that needs a native build and an Apple developer account.

**9. Private mode is a setting, on by choice.**
A notification's title and body both show on a lock screen, so hiding amounts means leaving them out of the notification entirely. The notification then carries a link to the app's page for today's figures, which sits behind Access.

**10. Routes.**
`GET /api/plan` (items with this month's status, and the month's totals still due and paid), `POST /api/plan`, `PUT /api/plan/:id`, `DELETE /api/plan/:id`, `GET /api/plan/suggestions`, `POST /api/plan/suggestions/:id` (confirm or dismiss), `PUT /api/plan/:id/status` (paid, skipped, clear), `GET /api/alert/preview` (a leading warning is returned as its own field, apart from the body), `POST /api/alert/test`, `GET` and `PUT /api/alert/settings` (time, zone, private mode, plus two read-only facts: whether delivery is configured, and when the last daily alert was sent). All behind the Access check.
The fields the app reads from each route are listed in `financial-agent-ui`'s change `add-accounts-plan-alert-screens`, design.md decision 10.

## Risks / Trade-offs

- [The alert says "covered" when a bill is missing from the plan] → Only confirmed items count and the preview lists them. Suggestions are re-run monthly and new ones are mentioned in the alert.
- [A variable bill comes in above its expected amount] → The expected amount is the owner's figure. Once it posts, the real amount is recorded and the plan shows the difference.
- [A card that is not synced can be charged without the app seeing it, so "cards are down" may be wrong for the owner's debt as a whole] → The alert names each card it left out, every day, so the line is never read as covering all cards.
- [Card data arrives about a day late, so "charged" lags] → The alert gives the date its numbers are from.
- [The matching window pairs the wrong transaction with an item] → One transaction pays one item, the plan shows which transaction paid what, and the owner can clear it.
- [ntfy adds a public name on the server] → Deny-all by default, one read user, a publish-only token, and it holds one short message a day.
- [Android may put the ntfy app to sleep to save battery, delaying the alert] → The phone steps turn battery optimization off for the app, and the three-morning check in the tasks watches the arrival time.
- [A notification with amounts is readable on a locked phone] → Private mode.
- [The server shares 2 GB with Cap Court] → ntfy is small and capped. The calculation is a few queries once a day.

## Migration Plan

1. `sync-accounts-simplefin` is deployed, accounts have roles, and at least two full months of history are in the ledger.
2. Deploy this change. Migration `005_plan_and_alerts` adds its tables and changes no existing row. No alert is sent until ntfy is configured.
3. Add a DNS-only record for `ntfy.capcourt.app`, and run the ntfy step of the setup script with that name.
4. Install the ntfy app, add the server and sign in, and send a test.
5. Review the suggestions, confirm the plan, and set each card's payment.
6. Check the preview against the bank's site, then leave the daily alert on.

Rollback: clear the ntfy settings in `/etc/finance.env` and restart; no alert is sent and the plan stays. `systemctl disable --now ntfy` removes the service.

