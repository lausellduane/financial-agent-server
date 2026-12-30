# Spec Delta

## Purpose

Tells the owner once a day, on their phone, whether the cash on hand covers what is still due before the next paycheck, and whether the cards are growing or shrinking this month.

## ADDED Requirements

### Requirement: Cash spoken for
The alert SHALL compare the cash in all `cash` accounts with the confirmed plan items that are unpaid and due on or before the next confirmed payday. It SHALL state the share of cash that is spoken for as a percentage, and the amount left free.

#### Scenario: Comfortably covered
- **WHEN** cash is $2,000 and unpaid items due before the next payday total $1,240
- **THEN** the alert says 62% is spoken for and $760 is free until the payday's date

#### Scenario: Short before payday
- **WHEN** cash is $1,000 and unpaid items due before the next payday total $1,300
- **THEN** the alert says cash is $300 short before the payday's date, and leads with that

#### Scenario: An unpaid item from earlier this month
- **WHEN** an item's day has passed this month and it is not marked paid or skipped
- **THEN** it is counted as still due and the alert names it as overdue

#### Scenario: No cash at all
- **WHEN** cash is zero or less
- **THEN** the alert gives the amounts and no percentage

### Requirement: The cash carries its date
The alert SHALL give, beside the cash amount, the day the bank read that balance, in the owner's time zone. With more than one `cash` account it SHALL give the oldest reading. The version with no amounts SHALL NOT carry the date.

#### Scenario: A balance read two days ago
- **WHEN** the latest sync worked today and the bank's balance for the cash account was read two days ago
- **THEN** the alert gives the cash amount "as of" that earlier day

#### Scenario: A balance with no date
- **WHEN** no cash balance carries a date
- **THEN** the alert gives the cash amount with no date

### Requirement: The horizon is the next payday
The period the alert covers SHALL end the day before the next confirmed payday. With no confirmed payday, it SHALL end on the last day of the month and the alert SHALL say so.

#### Scenario: Payday is today
- **WHEN** today is a payday and the pay has not arrived
- **THEN** today's pay is not counted as cash, and the period runs to the payday after it

#### Scenario: No payday in the plan
- **WHEN** the plan has no confirmed income item
- **THEN** the period ends on the last day of the month and the alert says no payday is set

### Requirement: Card movement this month
The alert SHALL state the total charged to `card` accounts and the total paid to them since the first of the month, and whether balances are up or down by the difference.

#### Scenario: Charging more than paying
- **WHEN** $900 has been charged and $600 paid this month
- **THEN** the alert says cards are up $300 this month

#### Scenario: Paying more than charging
- **WHEN** $400 has been charged and $600 paid this month
- **THEN** the alert says cards are down $200 this month

#### Scenario: Refunds
- **WHEN** a purchase is refunded on a card this month
- **THEN** the refund reduces the total charged, and is not counted as paid

#### Scenario: A card that is not synced
- **WHEN** the plan has a card that is not synced
- **THEN** the charged and paid totals cover the synced cards only, and the alert names the card it could not include

#### Scenario: No card is synced
- **WHEN** no `card` account is synced
- **THEN** the alert leaves out the charged and paid totals and says why

### Requirement: One alert each morning
The system SHALL send one alert a day at the configured local time, 8:00 a.m. Eastern unless changed. If the server was not running at that time, it SHALL send that day's alert when it next starts, unless it is already past 8:00 p.m.

#### Scenario: A normal morning
- **WHEN** the configured time arrives
- **THEN** one alert is sent, built from the latest synced data

#### Scenario: The server was down
- **WHEN** the server starts at 10:00 a.m. and today's alert has not been sent
- **THEN** it is sent then

#### Scenario: Never twice
- **WHEN** the server restarts after today's alert was sent
- **THEN** no second alert is sent that day

### Requirement: The alert says when it cannot be trusted
The alert SHALL NOT present numbers as current when they are not. It SHALL lead with the problem when the last successful sync is older than 36 hours, when a bank connection has failed, or when a `cash` account has no balance.

#### Scenario: Stale data
- **WHEN** the last successful sync was two days ago
- **THEN** the alert starts by saying the numbers are from that date

#### Scenario: A bank needs a sign-in
- **WHEN** the sync status says a bank connection failed to authenticate
- **THEN** the alert names that bank and says to sign in again

#### Scenario: No plan yet
- **WHEN** no plan item is confirmed
- **THEN** the alert says the plan needs confirming, gives the cash balance, and states no percentage

#### Scenario: A card has no payment set
- **WHEN** a `card` account has no `card-payment` item
- **THEN** the alert says that card's payment is not in the plan

### Requirement: Delivery stays on the owner's server
The alert SHALL be published to a notification service running on the owner's own server, and its text SHALL NOT be sent to any other service. Reading it SHALL require signing in to that service.

#### Scenario: Sending
- **WHEN** an alert is sent
- **THEN** it is published to the owner's notification service and to nothing else

#### Scenario: Someone without the sign-in
- **WHEN** a request with no valid sign-in asks the notification service for the alert topic
- **THEN** it is refused

#### Scenario: Delivery fails
- **WHEN** the notification service cannot be reached
- **THEN** the failure is recorded, sending is tried again within the hour, and at most one alert reaches the phone for that day

### Requirement: Preview and test
The owner SHALL be able to see today's alert without sending it, with the figures and plan items behind each number, and SHALL be able to send a test notification.

#### Scenario: Previewing
- **WHEN** the owner asks for a preview
- **THEN** the response has the alert's text, the cash accounts and balances used, and each item counted as due, and nothing is sent

#### Scenario: Testing delivery
- **WHEN** the owner sends a test
- **THEN** a notification marked as a test arrives, and it does not count as today's alert

### Requirement: The alert's state can be read
The system SHALL report whether delivery is configured and when the most recent daily alert was sent. A test notification SHALL NOT change that time.

#### Scenario: Delivery is not set up
- **WHEN** the notification service's settings are missing
- **THEN** the alert settings say delivery is not configured, and no daily alert is attempted

#### Scenario: After this morning's alert
- **WHEN** today's alert has been sent and a test is sent afterwards
- **THEN** the last-sent time is this morning's

### Requirement: Amounts can be kept off the lock screen
The owner SHALL be able to choose that the notification carries no dollar amounts. It then states only whether cash covers what is due, and opening it leads to the app, where the figures are shown after sign-in.

#### Scenario: Private mode on
- **WHEN** the owner has chosen to hide amounts and an alert is sent
- **THEN** the notification's text contains no dollar amount, and opening it leads to the app's page for today's figures

#### Scenario: Private mode off
- **WHEN** the owner has not chosen to hide amounts
- **THEN** the notification's text includes the percentage and the amounts
