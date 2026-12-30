# Spec Delta

## Purpose

Keeps the ledger and account balances up to date by fetching them from the owner's banks through a read-only aggregator, so nothing has to be downloaded and uploaded by hand.

## ADDED Requirements

### Requirement: Scheduled sync
The hosted server SHALL fetch accounts, balances and posted transactions from the aggregator by itself several times a day, without anyone signed in, staying within the aggregator's daily request allowance.

#### Scenario: New transactions arrive overnight
- **WHEN** a bank posts new transactions and the next scheduled sync runs
- **THEN** those transactions are in the ledger and each account's balance is updated, with no action from the owner

#### Scenario: Sync is not configured
- **WHEN** the server has no aggregator credential
- **THEN** no fetch is attempted, the rest of the app works as before, and the sync status says sync is not set up

### Requirement: Sync on request
The owner SHALL be able to start a sync at any time, and the system SHALL refuse a request that would exceed the aggregator's request allowance or overlap a sync already running.

#### Scenario: Owner asks for a sync
- **WHEN** the owner requests a sync and none is running
- **THEN** a sync runs and its outcome is returned

#### Scenario: A sync is already running
- **WHEN** the owner requests a sync while one is in progress
- **THEN** the request is refused with a message that a sync is already running, and no second fetch is made

#### Scenario: Too many requests today
- **WHEN** the owner requests a sync after the day's request allowance has been used
- **THEN** the request is refused with a message saying when the next sync can run

### Requirement: Account roles
Every account the aggregator reports SHALL have a role of `cash`, `card` or `ignored`, set by the owner. An account with no role SHALL be treated as new: it is listed, and none of its transactions or balances are stored.

#### Scenario: A new account appears
- **WHEN** a sync reports an account the app has not seen before
- **THEN** the account is listed as needing a role, and no transaction or balance of it is stored

#### Scenario: A card is linked weeks after the others
- **WHEN** a card that could not be linked at first is linked later
- **THEN** it appears as a new account needing a role, and the accounts already synced are unaffected

#### Scenario: Owner gives an account a role
- **WHEN** the owner sets a new account's role to `cash` or `card`
- **THEN** the next sync stores that account's transactions and balance

#### Scenario: Owner ignores an account
- **WHEN** the owner sets an account's role to `ignored`
- **THEN** no transaction or balance of that account is stored from then on

### Requirement: Synced transactions join the ledger
Posted transactions from accounts with the role `cash` or `card` SHALL be added to the same ledger as uploaded statements, each recorded with the account it came from, and categorized the same way an uploaded row is.

#### Scenario: A card purchase is synced
- **WHEN** a purchase posts on a `card` account and is synced
- **THEN** it appears in reports and answers as spending in its category, on the date it posted

#### Scenario: A pending transaction
- **WHEN** the aggregator reports a transaction that has not posted yet
- **THEN** it is not added to the ledger

### Requirement: No transaction is stored twice by sync
The system SHALL store each synced transaction once, however many times the aggregator reports it, and SHALL keep two separate transactions that share a date, description and amount.

#### Scenario: Overlapping sync windows
- **WHEN** two syncs both report the same transaction
- **THEN** the ledger holds it once

#### Scenario: Two identical charges on one day
- **WHEN** an account has two distinct transactions with the same date, description and amount
- **THEN** the ledger holds both

### Requirement: Card payments are not spending
A payment to a card SHALL NOT count as spending or as income, neither where it leaves a `cash` account nor where it arrives on the `card` account.

#### Scenario: Paying a card from the cash account
- **WHEN** a payment leaves a `cash` account and the same payment arrives on a `card` account
- **THEN** monthly spending includes neither row, and income includes neither row

#### Scenario: A refund on a card
- **WHEN** a merchant refund arrives on a `card` account
- **THEN** it reduces spending for that merchant as a refund does today, and is not treated as a card payment

### Requirement: Movements inside an account are not spending
A row that only moves cash within a brokerage account, to or from its core position, SHALL NOT count as spending, as income or as a deposit.

#### Scenario: Cash is swept into the core position
- **WHEN** a row moving cash into the account's core position is synced
- **THEN** monthly spending does not include it

#### Scenario: Cash is redeemed from the core position
- **WHEN** a row moving cash out of the account's core position is synced
- **THEN** it is neither income nor a deposit

#### Scenario: Interest on the swept cash
- **WHEN** interest earned on the swept cash is synced
- **THEN** it is income, as it is today

### Requirement: Balances are recorded
At each successful sync the system SHALL record, for every `cash` and `card` account, the balance the bank reported and the time the bank reported it for. For a `card` account the amount owed SHALL be recorded as a positive number.

#### Scenario: Balance after a sync
- **WHEN** a sync succeeds
- **THEN** each `cash` and `card` account shows its latest balance and the time that balance is from

#### Scenario: A card with money owed
- **WHEN** a `card` account has an unpaid balance
- **THEN** its recorded amount owed is positive, whichever sign the bank reports

#### Scenario: A cash account that also holds securities
- **WHEN** a `cash` account holds shares as well as cash
- **THEN** the cash recorded for it is the spendable cash, without the value of the shares

### Requirement: First sync brings history
When an account first gets a role of `cash` or `card`, the system SHALL fetch as much of its history as the aggregator provides, up to twelve months, and SHALL record the earliest date it holds for that account.

#### Scenario: An account is linked for the first time
- **WHEN** an account gets the role `cash` or `card`
- **THEN** its available history, up to twelve months, is added to the ledger and the earliest synced date is recorded

#### Scenario: A bank that keeps about three months
- **WHEN** the aggregator has only about 90 days for an account
- **THEN** those days are added, the fetch stops there without an error, and older history can still be uploaded

#### Scenario: Requests stay inside the aggregator's recommended range
- **WHEN** history is fetched, or a sync runs after the server was off for months
- **THEN** no single request asks for more than 45 days

#### Scenario: A quiet stretch inside the history
- **WHEN** an account has no transactions for 45 days and has older ones before that
- **THEN** the older ones are still fetched, and the fetch stops only after 90 days with nothing

### Requirement: Sync status
The system SHALL report when the last sync succeeded, the outcome of the last attempt, and any bank connection or account that failed, in words the owner can act on.

#### Scenario: Everything is working
- **WHEN** the owner reads the sync status after a successful sync
- **THEN** it shows the time of that sync and no problems

#### Scenario: A bank needs the owner to sign in again
- **WHEN** the aggregator reports that a bank connection failed to authenticate
- **THEN** the status names that bank and says to sign in again at the aggregator, and the other banks' data is still synced

#### Scenario: The aggregator refuses the credential
- **WHEN** the aggregator answers that access is revoked or payment is required
- **THEN** the status says so, no data is changed, and scheduled syncs keep being attempted at their normal times

### Requirement: A failed sync changes nothing it did not finish
A sync that fails for one account SHALL leave that account's stored transactions and balance as they were, and SHALL still store what it fetched for the others.

#### Scenario: One account returns incomplete data
- **WHEN** the aggregator marks one account's transaction list as incomplete
- **THEN** that account is skipped for this sync, the status says so, and the other accounts are updated

### Requirement: The aggregator credential stays on the server
The aggregator credential SHALL be held only in the server's own settings. It SHALL NOT appear in any API response, in the ledger database or its copies, or in any log line.

#### Scenario: Reading the sync status
- **WHEN** any API route is called
- **THEN** the response contains no part of the aggregator credential

#### Scenario: A fetch fails
- **WHEN** a request to the aggregator fails and the failure is logged
- **THEN** the log line holds no part of the credential, including the address it is embedded in

### Requirement: Uploads still work beside sync
CSV upload SHALL keep working as it does today. When an uploaded file is plainly a statement of a synced account, because most of its rows inside that account's synced dates pair with the account's rows by amount and day, the paired uploaded rows SHALL be removed so each transaction is counted once, whether the upload or the sync came first. When rows the upload kept are dated inside a period already synced, the upload SHALL succeed and SHALL warn that those rows may repeat synced transactions.

#### Scenario: History from before the first sync
- **WHEN** the owner uploads a statement whose rows are all earlier than any synced date
- **THEN** the rows are added with no warning

#### Scenario: A statement of a synced account
- **WHEN** the owner uploads a statement whose rows mostly pair with a synced account's rows, or a sync brings rows that pair with a statement uploaded before
- **THEN** the paired uploaded rows are removed, the synced rows stay, and rows only the statement has stay

#### Scenario: Blank lines and notes under an export
- **WHEN** an uploaded file has rows with no readable date and no amount, such as blank lines or a bank's closing notes
- **THEN** those rows are not stored, and the response says how many were left out

#### Scenario: A statement from a bank that is not synced
- **WHEN** an uploaded statement shares only a few amounts and days with a synced account
- **THEN** none of its rows are removed

#### Scenario: A statement that overlaps synced dates
- **WHEN** the owner uploads a statement with rows dated after an account's earliest synced date
- **THEN** the upload succeeds and its response says how many rows fall in a synced period and may be duplicates
