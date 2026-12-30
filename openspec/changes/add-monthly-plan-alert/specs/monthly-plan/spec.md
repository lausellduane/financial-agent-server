# Spec Delta

## Purpose

Holds the owner's recurring money in and out for a month (bills, subscriptions, card payments and paydays) as one confirmed list that other features can rely on.

## ADDED Requirements

### Requirement: Plan items
The system SHALL keep a list of plan items. Each item has a name, a kind (`bill`, `subscription`, `card-payment` or `income`), an expected amount, and when in the month it falls. A `card-payment` item belongs to one card: a synced `card` account, or a card that is not synced, which the owner names.

#### Scenario: Adding a bill
- **WHEN** the owner adds a bill with a name, an amount and a day of the month
- **THEN** it is in the plan as a confirmed item

#### Scenario: A card payment needs its card
- **WHEN** the owner adds a `card-payment` item naming neither a `card` account nor a card that is not synced
- **THEN** the item is refused with a message saying which card accounts exist and that a card that is not synced can be named

#### Scenario: A card that could not be linked
- **WHEN** the owner adds a `card-payment` item for a card that is not synced, with the card's name and how its payment reads where it leaves the cash account
- **THEN** it is in the plan as a confirmed item, marked as not synced

#### Scenario: One payment per card
- **WHEN** the owner adds a second `card-payment` item for a card that already has one
- **THEN** the item is refused, and the existing item can be edited instead

### Requirement: Paydays can repeat within a month
An `income` item SHALL support being paid on one or two fixed days of the month, or every two weeks from a known date.

#### Scenario: Paid twice a month
- **WHEN** an income item is set to the 15th and the last day of the month
- **THEN** the next payday after the 16th is the last day of that month

#### Scenario: Paid every two weeks
- **WHEN** an income item is set to every two weeks from a given Friday
- **THEN** the next payday is the first date in that series after today

#### Scenario: A day the month does not have
- **WHEN** an item is set to the 31st and the month has 30 days
- **THEN** it falls on the 30th that month

### Requirement: Suggestions from history
The system SHALL suggest plan items from the ledger: a charge from the same merchant in at least two of the last three full months with a similar amount, and deposits categorized as income. A charge made on a `card` account SHALL NOT be suggested, because it leaves cash through that card's payment. A suggestion SHALL show what it was based on.

#### Scenario: A recurring subscription
- **WHEN** the ledger has a charge from one merchant in each of the last three months for the same amount
- **THEN** a suggested subscription or bill appears with that merchant, that amount, the usual day, and the dates it was seen

#### Scenario: A subscription charged to a card
- **WHEN** the ledger has a charge from one merchant on a `card` account in each of the last three months for the same amount
- **THEN** it is not suggested

#### Scenario: A one-off purchase
- **WHEN** a merchant appears in only one of the last three months
- **THEN** no item is suggested for it

#### Scenario: Not enough history
- **WHEN** the ledger holds less than two full months
- **THEN** no suggestions are made and the response says more history is needed

### Requirement: Only confirmed items count
A suggested item SHALL NOT be used by any calculation until the owner confirms it. The owner SHALL be able to confirm it as is, confirm it with changes, or dismiss it, and a dismissed suggestion SHALL NOT be suggested again.

#### Scenario: Confirming a suggestion
- **WHEN** the owner confirms a suggested item
- **THEN** it becomes a confirmed plan item

#### Scenario: Dismissing a suggestion
- **WHEN** the owner dismisses a suggested item and suggestions are made again later
- **THEN** that merchant is not suggested again

#### Scenario: Card payments are never guessed
- **WHEN** suggestions are made
- **THEN** no `card-payment` item is suggested with an amount, and each `card` account without one is listed as needing a payment amount from the owner

#### Scenario: Payments to a card that is not synced
- **WHEN** the cash account shows card payments in at least two of the last three months that arrive on no synced card
- **THEN** that card is listed as a card that is not synced and needs a payment amount, with how its payment reads and the dates it was seen, and no amount is suggested

### Requirement: Items are marked paid by matching transactions
For each month, a confirmed item SHALL be marked paid when a transaction arrives that matches its merchant and falls within the item's window for that month. The amount actually paid SHALL be recorded.

#### Scenario: A bill is paid
- **WHEN** a transaction from the item's merchant posts within a few days of the item's day
- **THEN** the item is marked paid for that month with the amount that posted

#### Scenario: A bill that varies
- **WHEN** an electric bill expected at $120 posts at $141
- **THEN** the item is marked paid with $141, and its expected amount is unchanged

#### Scenario: A card payment is made
- **WHEN** payments to a card in a month add up to at least the item's amount
- **THEN** that card's item is marked paid for the month

#### Scenario: Part of a card payment is made
- **WHEN** payments to a card in a month add up to less than the item's amount
- **THEN** the item stays unpaid and shows how much is still due

#### Scenario: A payment to a card that is not synced
- **WHEN** payments leaving the cash account that read as the item's card add up, in a month, to at least the item's amount
- **THEN** that card's item is marked paid for the month

#### Scenario: A card is linked later
- **WHEN** a card that was not synced becomes a synced `card` account and the owner points its item at that account
- **THEN** from then on the item is marked paid by payments arriving on the card, and earlier months stay as recorded

#### Scenario: One transaction, one item
- **WHEN** two items could both match the same transaction
- **THEN** it marks only one of them paid

### Requirement: A month's totals
The system SHALL report, for the current month, the total of confirmed outflow items still due and the total already paid. A bill or subscription whose latest charge was made on a `card` account SHALL count toward neither total and SHALL never be due, because that card's payment covers it.

#### Scenario: Part of the month is paid
- **WHEN** a $1,400 mortgage is paid, a $120 bill is due, and $100 of a $250 card payment has been made
- **THEN** the total paid is $1,500 and the total still due is $270

#### Scenario: A subscription charged to a card
- **WHEN** a confirmed $15.49 subscription was last charged on a `card` account and has not been charged this month
- **THEN** it is shown as charged to that card, and the total still due does not include it

### Requirement: The owner can correct the plan's status
The owner SHALL be able to mark an item paid or skipped for a month by hand, and undo that.

#### Scenario: A bill paid some other way
- **WHEN** the owner marks an item paid for this month
- **THEN** it no longer counts as due this month, and next month it is due again

#### Scenario: Skipping a month
- **WHEN** the owner marks an item skipped for this month
- **THEN** it does not count as due this month

### Requirement: Editing and removing items
The owner SHALL be able to change any field of a plan item or remove it, and the change SHALL apply from the current month on without altering how past months were recorded.

#### Scenario: Raising a card payment
- **WHEN** the owner raises a card's payment amount in the middle of a month in which it is not yet paid
- **THEN** the new amount is what is due this month

#### Scenario: Removing an item
- **WHEN** the owner removes an item
- **THEN** it is no longer due, and earlier months still show what was paid
