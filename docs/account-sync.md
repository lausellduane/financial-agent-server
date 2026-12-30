# Account sync: routes

The routes the app uses for synced accounts. All are under `/api`, so on the hosted server each needs a valid Cloudflare Access sign-in. None of them ever returns any part of the SimpleFIN access.

Amounts are integer cents. Times are ISO 8601 in UTC. Days are `YYYY-MM-DD`.

## `GET /api/accounts`

Every account SimpleFIN has reported.

```json
{
  "accounts": [
    {
      "id": "ACT-...",
      "institution": "Example Brokerage",
      "name": "Cash Management (0001)",
      "currency": "USD",
      "role": "cash",
      "owedIsNegative": true,
      "cashIsAvailable": true,
      "earliestSynced": "2026-09-30",
      "hasTransactions": true,
      "balance": {
        "amountCents": 279000,
        "balanceDate": "2026-12-29T05:00:00.000Z",
        "fetchedAt": "2026-12-29T06:56:04.000Z"
      }
    }
  ]
}
```

- `role` is `cash`, `card`, `ignored`, or `null` for an account that has none yet. Nothing is stored from an account whose role is `null` or `ignored`.
- `balance` is the latest reading, or `null` before the first one. For a `card`, `amountCents` is what is owed, as a positive number. For a `cash` account it is the spendable cash.
- `owedIsNegative` says how a card's bank reports money owed. `cashIsAvailable` says whether a cash account's spendable cash is its available balance (true for one that also holds securities) or its balance.
- `earliestSynced` is the day of the oldest synced row, or `null`.
- `hasTransactions` says whether any row is stored for the account.

Before anything has synced:

```json
{"accounts":[]}
```

## `PUT /api/accounts/:id`

Sets what an account is used for, or how its balance is read. Send any of:

```json
{ "role": "card", "owedIsNegative": true, "cashIsAvailable": true }
```

The reply is `{ "account": { ... } }`, the account as it now is, in the shape above.

Setting a role fetches nothing by itself. The next sync brings a newly enabled account's history, about 90 days of it. It is fetched 45 days at a time, the most SimpleFIN recommends for one request, and stops after two windows in a row with nothing in them. Setting `ignored` stops anything more being stored, and leaves the rows already stored.

| Reply | When |
| --- | --- |
| `400 {"error":"The role must be cash, card or ignored."}` | Any other role |
| `400 {"error":"owedIsNegative must be true or false."}` | A flag that is not a boolean |
| `400 {"error":"Nothing to change. Send role, owedIsNegative or cashIsAvailable."}` | An empty change |
| `404 {"error":"There is no such account."}` | An id SimpleFIN has not reported |

## `GET /api/sync`

How the sync is doing.

```json
{
  "configured": true,
  "running": false,
  "lastSuccessAt": "2026-12-29T06:56:04.000Z",
  "last": {
    "startedAt": "2026-12-29T12:56:00.000Z",
    "finishedAt": "2026-12-29T12:56:03.000Z",
    "outcome": "partial",
    "added": 12,
    "problems": [
      {
        "code": "con.auth",
        "message": "Authentication failed for Example Card Bank",
        "institution": "Example Card Bank",
        "account": null
      }
    ],
    "manual": false
  },
  "nextScheduledAt": "2026-12-29T18:56:00.000Z",
  "nextManualAllowedAt": null
}
```

- `configured` is false when the server has no SimpleFIN access. Everything else is then `null` or false, and uploads still work.
- `last` is the latest attempt. `lastSuccessAt` is the last time data came in, which can be earlier.
- `last.outcome`:
  - `ok`: everything asked for was stored.
  - `partial`: some accounts were skipped. `problems` says which and why. The rest were stored.
  - `failed`: nothing was stored.
- `nextManualAllowedAt` is `null` when a sync can be asked for now, or the time today's allowance resets.

`problems[].code` is one of:

| Code | Meaning | What to do |
| --- | --- | --- |
| `con.auth` | A bank needs you to sign in again | Sign in to that bank on SimpleFIN's site |
| `con.` and other `con.` codes | A bank's connection failed | Usually clears by itself; otherwise check SimpleFIN's site |
| `act.failed`, `act.missingdata` | One account could not be read in full | Nothing; it is skipped this time and tried again |
| `revoked` | SimpleFIN refused the access | Claim a new setup token on the server |
| `payment` | The SimpleFIN subscription has lapsed | Renew it |
| `unavailable` | SimpleFIN could not be reached | Nothing; the next sync tries again |
| `limit` | Adding the rows would pass the ledger's row limit | Clear old data, or raise the limit |
| `allowance` | The day's requests ran out during a first fetch | Nothing; the rest follows at the next sync |
| `gen.` codes, `legacy` | A general message from SimpleFIN | Read the message |
| `internal` | The sync stopped on an error of its own | Check the server's log |

With sync not set up:

```json
{"configured":false,"running":false,"lastSuccessAt":null,"last":null,"nextScheduledAt":null,"nextManualAllowedAt":null}
```

## `POST /api/sync`

Starts a sync now. No body.

| Reply | When |
| --- | --- |
| `200 {"status":"done","run":{...}}` | The sync finished. `run` has the shape of `last` above, with `manual: true`. A failed sync is still a `200`: read `run.outcome` |
| `202 {"status":"running"}` | The sync is taking more than 20 seconds, as a first fetch can. It carries on by itself: poll `GET /api/sync` until `running` is false |
| `409 {"error":"A sync is already running."}` | One is in progress |
| `429 {"error":"Today's sync allowance is used up.","nextAllowedAt":"..."}` | The daily budget of requests is spent |
| `503 {"error":"Sync is not set up on this server."}` | No SimpleFIN access is saved |

## Uploads and synced accounts

A transaction is counted once, whichever way it arrived first.

A bank's export and the sync describe one charge in different words, so wording cannot pair them. Day and amount can, but two banks can show the same amount on the same day, so one match proves nothing. The rule (`upload-repeats.ts`):

- An uploaded file is read as a statement of a synced account when at least 3 of its rows pair with that account's rows, and those pairs are at least half of the file's rows inside the account's synced dates.
- Two rows pair when the amount and its direction are the same and the dates are at most 3 days apart. Each synced row pairs with one uploaded row, so two equal charges need two synced rows.
- The paired uploaded rows are deleted. The synced copies stay: they carry the account and the bank's own id. Rows only the file has stay too.
- A file from a bank that is not synced does not reach the threshold, and keeps every row.

This runs after each sync and after each upload that stored something. A statement that straddles the start of the synced dates with fewer than 3 rows inside them is left alone, and those rows stay doubled.

### `POST /api/upload`

When rows were removed this way, the reply says so, and `added`, `duplicates` and `total` count what is left:

```json
{ "added": 1, "duplicates": 4, "total": 5, "repeatsRemoved": 4 }
```

Rows with no readable date and no amount are not transactions: blank lines, and the notes a bank puts under its export. They are not stored, and the reply counts them:

```json
{ "added": 98, "duplicates": 0, "total": 98, "ignored": 12 }
```

Rows like that stored by earlier uploads are removed when the server starts.

When rows the upload kept are dated on or after the earliest synced day of any account, the reply also has:

```json
{
  "syncedOverlap": { "rows": 2, "since": "2026-09-30" },
  "warning": "2 of these rows are dated on or after 2026-09-30, where accounts are already synced, and may repeat synced transactions."
}
```

The upload still goes through; the count is there so the owner can decide. Neither field is present when nothing kept overlaps, when nothing is synced, or when the upload added no rows.
