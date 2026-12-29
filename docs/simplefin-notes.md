# What SimpleFIN returns

Notes from the first real check of the SimpleFIN connection, on 2026-12-29, made with `finance-simplefin-check --history`. They record the shape of the data that the sync in `openspec/changes/sync-accounts-simplefin` is built on. Amounts, account numbers and merchant names are left out.

## What was linked

| Institution | Accounts returned | Kind |
| --- | --- | --- |
| Fidelity Investments | 1 | A cash management account that also holds securities |
| American Express | 2 | Two cards. One had no balance and no transactions |
| Chase Bank | 1 | One card |
| Best Buy card (Citibank) | none | Not linked yet: the account is locked at the bank, and the owner is sorting that out with them |
| CareCredit (Synchrony) | none | Could not be linked: the connector failed with no clear message, while the account itself signs in normally. Planned for as staying unlinked |

No problems were reported by SimpleFIN for the accounts that did come back.

## Fields

- Every account gave a currency (`USD`), a balance, an available balance and a balance date of the same day.
- Every transaction had an id, a posted date, a description and a time of purchase (`transacted_at`).
- No pending transactions were returned, on any account.
- A posted time is stored as its date in UTC. The dates read this way matched the days shown by the check.
- No description was empty.
- Account names end in the last four digits of the account, in brackets.

## Balances

- **Cards report money owed as a negative balance.** Both cards with a balance did. The amount owed is the balance with its sign flipped.
- A card with nothing owed reports zero.
- The cash account reports a positive balance.
- **The cash account's two figures differ.** It holds securities as well as cash. `balance` is the whole account's value and `available-balance` is the spendable cash, about a third of it when checked. The owner confirmed this against the bank's site on 2026-12-29. **The alert uses the available balance.**
- **Cards report an available balance of zero**, so that field means nothing on a card and is ignored there.

## History

About 90 days, on every account: the earliest transaction was between 71 and 90 days before the check. Asking for older windows returned nothing. The design allowed for up to twelve months; older history has to come from CSV uploads.

## How rows read

Descriptions are in the bank's own wording and mixed case. On the cash account each one ends with a marker in brackets for the kind of position it settled in.

**On cards, money in is one of two things:**

- A payment to the card. All three wordings seen contain `PAYMENT - THANK`: an automatic payment (cut short after `THANK`), a mobile payment and an online payment. Today's rules call these `money-in`. The sync design wants them as `credit-cards`, so the card rule in task 5.1 keys on this wording.
- A statement credit from the card issuer for a merchant offer. Today's rules already give it the merchant's category, so it reduces that spending like a refund.

**On the cash account, rows that are not spending or income:**

- **Sweeps to and from the core position.** `PURCHASE INTO CORE ACCOUNT ...` and `REDEMPTION FROM CORE ACCOUNT ...` move cash between the account's uninvested cash and its bank sweep. They are frequent and are not in the CSV exports the rules were written for. Today's rules read a redemption as `money-in` and leave a purchase for the model, which would count it as spending. **They need a rule that makes both `transfers`**, in the same way as brokerage buys and sells.
- Brokerage buys and sells, dividends, interest, payroll, fee rebates and transfers to and from a payment app all read as they do in the CSV exports, apart from the trailing marker, and today's rules categorize them correctly.

## How common each kind of row is

From the second check, over about 25 days:

- On the cash account, 31 of 107 rows were sweeps: 26 of the 34 money-in rows and 5 of the 73 money-out rows. The rest of the money out was debit card purchases and direct debits, with one cash advance. Card payments to other banks are among the direct debits.
- On a card, money out was purchases plus two rows from the issuer itself: an interest charge and a fee. They add to the balance, so they count as charged. A rule files them under `other`.

## What this changes in the plan

- The first fetch reaches back about 90 days, not twelve months.
- Card balances need their sign flipped. The per-account flag in the design covers it, and its default for a card should be "negative means owed".
- Core sweeps need a transfers rule before any synced row is categorized.
- The card payment rule can key on `PAYMENT - THANK`.
- The cash figure for the alert is the available balance, which is the default for a cash account.
- Two cards are not linked, and one may never be. The sync treats an account that appears later as new, and the monthly plan lets a card payment belong to a card that is not synced.
