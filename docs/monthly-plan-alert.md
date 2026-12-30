# The monthly plan and the daily alert

The plan is your list of recurring money in and out: bills, subscriptions, card payments and paydays. The daily alert compares the cash you have with what the plan says is still due before your next payday, and says whether the cards are growing or shrinking this month.

All routes are under `/api`, so on the hosted server each needs a valid Cloudflare Access sign-in. Amounts are integer cents. Times are ISO 8601 in UTC. Days are `YYYY-MM-DD` and months `YYYY-MM`, in the alert's time zone.

## The plan

A plan item has:

| Field | What it is |
| --- | --- |
| `name` | What you call it |
| `kind` | `bill`, `subscription`, `card-payment` or `income` |
| `amountCents` | The expected amount, above zero |
| `schedule` | `{"type":"monthly","days":[15]}`, `{"type":"monthly","days":[15,31]}` or `{"type":"biweekly","anchor":"2026-12-04"}`. A day the month does not have is its last day |
| `match` | The text a transaction must carry to pay it: the cleaned merchant name, or words in the row's description. Left out, the name is used |
| `accountId` | `card-payment` only: the synced card account it belongs to |

A card payment belongs to one card, and a card has one payment. For a card that is not synced, leave `accountId` out and give `match`: how the payment reads where it leaves your cash account.

Only **confirmed** items count. A suggestion counts for nothing until you confirm it.

### Suggestions

Suggestions come from the ledger by fixed rules. No row and no merchant name is sent to the model.

- Looked at: the last three full months. A month is full when the ledger's first row is on or before its 3rd. With fewer than two, nothing is suggested and the reply says more history is needed.
- A **bill or subscription**: one merchant, charged once a month in at least two of those months, in a spending category, with every amount within 20% of the smallest. Suggested at the median amount and the usual day. A merchant charged more than once in any month is not suggested. A charge made on a synced card is not suggested either: it leaves your cash through that card's payment, which is its own item, so it would be counted twice.
- A **payday**: income from one source in at least two of those months, amounts within 20%, arriving every two weeks or on one or two days of the month.
- **Card payments are never guessed.** Each card account with no payment is listed, and so is each card seen only from the cash side: card payments leaving a cash account, in at least two of the months, that arrive on no synced card. You give the amount.
- A dismissed merchant is not suggested again. Neither is one already in the plan.

### Marking items paid

Matching runs after every sync and every upload that stored rows.

- A **bill, subscription or payday** is paid by the earliest transaction carrying its match text, in the right direction, dated from 7 days before to 10 days after its day. One transaction pays one item. The amount that posted is recorded; the expected amount stays yours.
- A **synced card** is paid by payments arriving on that card in the calendar month. Short of its amount, the rest is still due.
- A **card that is not synced** is paid from the cash side: card payments leaving a cash account that carry its match text, summed over the calendar month. A payment that also arrives on a synced card (same amount, the card's date from 2 days before to 5 days after) is never counted here.
- A **bill or subscription charged to a synced card** is never due from cash, paid or not, and is left out of the month's totals and the alert. Which account it is charged to is read from its latest charge, so one moved from a card to the cash account is due from cash again. `finance-plan` shows such an item as "charged to" its card.
- A month you mark `paid` or `skipped` by hand is never overwritten. Clearing the mark gives the month back to matching.
- Matching records last month and this month. Last month is left alone for an item changed since it ended, so an edit, or pointing an item at a newly synced card, never rewrites an earlier month.

## The alert's arithmetic

| Figure | How it is worked out |
| --- | --- |
| Cash | The sum over `cash` accounts of the spendable cash: the available balance, or the balance when the bank gives none |
| Next payday | The earliest date after today in any confirmed income schedule. Today's own payday is not "next" |
| Period | From today to the day before the next payday. With no payday in the plan, to the end of the month, and the alert says so |
| Due | Confirmed bills, subscriptions and card payments that are not paid or skipped and fall on or before the period's end. An item whose day has passed this month is included and named as overdue. A part-paid card counts its remainder |
| Spoken for | Due divided by cash, as a whole percentage. Left out when cash is zero or less, or nothing is confirmed |
| Free | Cash less due. Below zero, the alert leads with how much cash is short |
| Charged | This month's rows on `card` accounts other than payments and transfers. A refund lowers it. Interest and fees count |
| Paid | This month's payments arriving on `card` accounts |

Charged and paid cover synced cards only. A card in the plan that is not synced is named as left out. With no card synced, the line is replaced by the reason.

The alert leads with the problem, and is sent at high priority, when:

- the last sync that worked is more than 36 hours old;
- a bank needs you to sign in again, or its connection failed;
- a cash account has no balance, or no account has the role cash.

It also says when no item is confirmed, and names each card account with no payment in the plan.

### A worked example

Invented figures. Today is Tuesday, January 12, 2027.

| | |
| --- | --- |
| Cash | $4,200 available in one cash account |
| Pay | every two weeks from Friday, January 8, so the next payday is **Friday, January 22** |
| Electric | $120 on the 9th, not paid: **overdue** |
| Mortgage | $1,400 on the 15th |
| Car payment | $415 on the 18th |
| Blue Card | $250 on the 20th, nothing paid yet |
| Green Card | $150 on the 27th. $600 was paid on January 5, so it is paid, and it falls after the payday anyway |
| Store Card | $100 on the 28th, a card that is not synced |
| Card rows this month | Blue: $612.40 groceries and $200.00 shopping. Green: $88.60 gas, and the $600 payment |

- Due before January 22: 120 + 1,400 + 415 + 250 = **$2,185**
- Spoken for: 2,185 ÷ 4,200 = 52.02…, so **52%**
- Free: 4,200 − 2,185 = **$2,015**
- Charged: 612.40 + 200.00 + 88.60 = **$901**. Paid: **$600**. Up **$301**

The notification:

> **52% of cash is spoken for**
> $2,015 free until payday on Fri, Jan 22. Cash $4,200 as of Jan 11, due $2,185.
> Due: Electric $120 (Jan 9, overdue), Mortgage $1,400 (Jan 15), Car payment $415 (Jan 18), Blue Card $250 (Jan 20).
> Cards this month: charged $901, paid $600. Up $301.
> Not counted: Store Card (not synced).

With $1,800 of cash instead, the title is "$385 short before payday" and the first line is "Cash $1,800 as of Jan 11 does not cover $2,185 due before payday on Fri, Jan 22."

"As of" is the day the bank read the balance, in the alert's time zone. SimpleFIN fetches from a bank about once a day, so that day can be a day or two before the alert even when every sync has worked. With more than one `cash` account it is the oldest reading. The title and the private version carry no date.

The notification names the first four due items and counts the rest ("and 2 more"). The preview lists them all. Whole dollars are written without cents.

### Private mode

With `privateMode` on, the notification carries no amount and no percentage. Its title is one of "Cash covers what is due", "Cash is short before payday", "The plan needs confirming" or "Today's numbers need a look", and its text ends "Open the app for today's figures." Tapping it opens the app, where the figures sit behind the sign-in.

## When it is sent

- Once a day at the configured local time: `08:00` in `America/New_York` unless changed.
- If the last sync that worked is more than 6 hours old and today's sync allowance has room, a sync is asked for first. The alert waits up to five minutes for it and goes out whether or not it works; an alert built on old numbers says so.
- If the server was off at the time, the alert goes out when it starts, unless it is by then 8:00 p.m. or later.
- The day is recorded before anything is published. A restart never sends a second alert for the same day. If a send was cut short, so that nobody can tell whether it arrived, it is not tried again that day.
- If ntfy refuses the alert or cannot be reached, the failure is recorded and sending is tried again each hour until the day ends.
- With `NTFY_URL`, `NTFY_TOPIC` or `NTFY_TOKEN` unset, no alert is attempted. `NTFY_URL` must be an address on the server itself; anything else is reported as a problem and not used.

## Routes

### `GET /api/plan`

This month's confirmed items with their status, and the month's totals.

```json
{
  "month": "2026-12",
  "items": [
    {
      "id": 3,
      "name": "Blue Card",
      "kind": "card-payment",
      "amountCents": 25000,
      "schedule": { "type": "monthly", "days": [20] },
      "match": "",
      "state": "confirmed",
      "accountId": "ACT-...",
      "synced": true,
      "month": "2026-12",
      "dates": ["2026-12-20"],
      "occurrences": [{ "date": "2026-12-20", "paidCents": 10000, "transactionId": null, "paidOn": "2026-12-06" }],
      "status": "part-paid",
      "manual": null,
      "paidCents": 10000,
      "dueCents": 15000,
      "paidOn": "2026-12-06",
      "paidBy": null
    }
  ],
  "totals": { "dueCents": 27000, "paidCents": 150000 },
  "cardsNeedingPayment": [{ "accountId": "ACT-...", "label": "Example Card Bank / Green Card (0003)" }],
  "unsyncedCards": [{ "match": "STORE CARD PAYMENT", "basis": [{ "date": "2026-11-19", "amountCents": 10000 }] }]
}
```

- `status` is `paid`, `part-paid`, `due`, `skipped` or `on-card` for money out, and `received` or `expected` for income. `on-card` is a bill or subscription charged to a synced card: `onCard` holds that card's account id (null otherwise) and `dueCents` is 0. `manual` is `paid` or `skipped` when you set the month by hand.
- `paidBy` is the transaction that paid it (`date`, `description`, `amountCents`) when one transaction did. A card paid by several payments has none.
- `synced` is `true` or `false` for a card payment and `null` otherwise.
- `totals` cover money out only. `dueCents` is the sum of the items' `dueCents`. `paidCents` is the sum of their `paidCents`, with a month marked paid by hand counted at its expected amount when no transaction paid it.

### `POST /api/plan`

Adds a confirmed item. Body: `name`, `kind`, `amountCents`, `schedule`, and `match` or `accountId` as above. Answers `201` with `{ "item": … }`, or `400` with `{ "error": … }` saying what is wrong. A card payment naming no card is refused with the list of card accounts; a second payment for a card is refused with the name of the first.

### `PUT /api/plan/:id`

Changes a confirmed item. Send only the fields that change. The change applies from this month on. `404` when there is no such item.

### `DELETE /api/plan/:id`

Removes an item. It is no longer due; earlier months keep what they recorded. Answers `{ "removed": true }`.

### `PUT /api/plan/:id/status`

Body: `{ "status": "paid" | "skipped" | "clear", "month": "2026-12" }`. `month` defaults to this month. Answers `{ "status": … }` with the month's record.

### `GET /api/plan/suggestions`

```json
{
  "enoughHistory": true,
  "message": null,
  "months": ["2026-09", "2026-10", "2026-11"],
  "suggestions": [
    {
      "id": 7,
      "name": "STREAMCO",
      "kind": "subscription",
      "amountCents": 1549,
      "schedule": { "type": "monthly", "days": [14] },
      "match": "STREAMCO",
      "state": "suggested",
      "basis": [
        { "date": "2026-10-14", "amountCents": 1549 },
        { "date": "2026-11-14", "amountCents": 1549 }
      ]
    }
  ],
  "cardsNeedingPayment": [],
  "unsyncedCards": []
}
```

`basis` is the rows a suggestion came from. With too little history, `enoughHistory` is `false`, `message` says why and `suggestions` is empty. A suggestion keeps its `id` between calls while its figures stay the same.

### `POST /api/plan/suggestions/:id`

Body: `{ "action": "confirm", "changes": { … } }` or `{ "action": "dismiss" }`. `changes` is optional and takes the same fields as `PUT /api/plan/:id`. Confirming answers `{ "item": … }`; dismissing answers `{ "dismissed": true }` and that merchant is not suggested again.

### `GET /api/alert/preview`

Today's alert, built from the ledger as it stands. Sends nothing and records nothing.

```json
{
  "title": "52% of cash is spoken for",
  "body": "$2,015 free until payday on Fri, Jan 22. Cash $4,200 as of Jan 11, due $2,185.\n…",
  "privateTitle": "Cash covers what is due",
  "privateBody": "Something in the plan is overdue. Open the app for today's figures.",
  "warning": null,
  "priority": "default",
  "figures": {
    "today": "2027-01-12",
    "cashCents": 420000,
    "cashAsOf": "2027-01-11",
    "cashAccounts": [{ "id": "ACT-...", "label": "Example Bank / Checking (0001)", "amountCents": 420000, "balanceDate": "2027-01-12T03:59:35.000Z" }],
    "nextPayday": "2027-01-22",
    "horizonEnd": "2027-01-21",
    "dueCents": 218500,
    "dueItems": [{ "itemId": 4, "name": "Electric", "kind": "bill", "date": "2027-01-09", "dueCents": 12000, "overdue": true }],
    "spokenForPct": 52,
    "freeCents": 201500,
    "cards": { "chargedCents": 90100, "paidCents": 60000, "changeCents": 30100 },
    "cardsLeftOut": ["Store Card"]
  }
}
```

`warning` holds anything that makes the numbers untrustworthy or incomplete, as its own field. The body also starts with the untrustworthy part. `figures.cards` is `null` when no card is synced, and `spokenForPct` is `null` when there is no percentage to give.

### `POST /api/alert/test`

Sends a notification titled "Test from your finance app", with no amounts. Answers `{ "delivered": true, "message": … }`; `503` when delivery is not set up; `502` when ntfy refused it or could not be reached. A test is not the day's alert and does not change `lastSentAt`.

### `GET /api/alert/settings` and `PUT /api/alert/settings`

```json
{
  "time": "08:00",
  "zone": "America/New_York",
  "privateMode": false,
  "deliveryConfigured": true,
  "deliveryProblem": null,
  "lastSentAt": "2026-12-29T13:00:02.000Z"
}
```

`PUT` takes `time` (`HH:MM`, 24-hour), `zone` (a name such as `America/New_York`) and `privateMode`, any of them. The last three fields are read-only: whether delivery is set up, what is wrong with its settings when they are present but unusable, and when the most recent daily alert was handed to ntfy.

## What is not here yet

- The Plan and Alert screens are separate work in `financial-agent-ui`. Until they exist the plan is edited through these routes.
- A card that is not synced can be dismissed from the list only by adding it to the plan.
