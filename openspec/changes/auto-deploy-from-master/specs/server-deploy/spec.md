# Spec Delta

## Purpose

Brings the commit at the head of `master` to the running server without anyone connecting to it, only after its checks have passed, and puts the server back as it was when the new commit does not start.

## ADDED Requirements

### Requirement: The server follows master
While automatic deploy is on, the server SHALL check `master` at least every five minutes and SHALL deploy its newest commit when the server is not already running it and that commit's Test check has passed. It SHALL deploy the commit it checked, not whatever `master` has become since.

#### Scenario: A merge whose check has passed
- **WHEN** a pull request is merged and the Test check on the new head of `master` passes
- **THEN** the server is running that commit within ten minutes, with no one connecting to it

#### Scenario: Nothing new
- **WHEN** the server is already running the head of `master`
- **THEN** nothing is restarted and nothing is sent

#### Scenario: Two merges close together
- **WHEN** a second commit reaches `master` while the first is being checked
- **THEN** the server deploys only a commit whose own check it has seen pass

### Requirement: An unchecked commit is never deployed
The server SHALL NOT deploy a commit whose Test check is missing, still running, failed or cancelled, and SHALL NOT deploy when it cannot reach GitHub to find out.

#### Scenario: The check is still running
- **WHEN** the head of `master` has a Test check that has not finished
- **THEN** the server waits and looks again at the next check

#### Scenario: The check failed
- **WHEN** the head of `master` has a failed Test check
- **THEN** the server keeps running what it has and tells the owner once that the commit is held

#### Scenario: GitHub cannot be reached
- **WHEN** the request for the check fails or is refused
- **THEN** nothing is deployed, and the owner is told if `master` has been ahead of the server for more than an hour

### Requirement: A deploy that does not start is undone
After a deploy the server SHALL confirm the app answers. When it does not, the server SHALL return to the commit it was running, confirm the app answers again, and SHALL NOT try the failed commit again.

#### Scenario: The new commit does not start
- **WHEN** the app does not answer within the allowed time after a deploy
- **THEN** the server is back on the previous commit and answering, and the failed commit is not retried at the next check

#### Scenario: A later commit fixes it
- **WHEN** a newer commit reaches `master` after a failed one and its Test check passes
- **THEN** the newer commit is deployed

#### Scenario: Going back does not work either
- **WHEN** the app does not answer on the previous commit either
- **THEN** automatic deploy turns itself off and the owner is told, with where the backup taken before the deploy is

### Requirement: The ledger is backed up first
The server SHALL take a backup of the ledger before every automatic deploy, and SHALL NOT restore a backup by itself.

#### Scenario: A deploy begins
- **WHEN** an automatic deploy is about to change the running code
- **THEN** a backup of the ledger exists from before the change

### Requirement: The owner is told the outcome
The server SHALL send the owner a notification for each deploy, each return to the previous commit, and each commit held by a failed check. A notification SHALL name the commit and its title and SHALL NOT contain an amount, a balance or a transaction. The same held commit SHALL be reported once.

#### Scenario: A deploy succeeds
- **WHEN** a commit is deployed and the app answers
- **THEN** the owner gets a notification naming the commit and its title

#### Scenario: The server went back
- **WHEN** a deploy is undone
- **THEN** the owner gets a high-priority notification naming the failed commit and the commit now running

#### Scenario: Notifications are not set up
- **WHEN** the server has no notification service configured
- **THEN** deploys still happen and the outcomes are in the server's log

#### Scenario: The server's own commands changed
- **WHEN** the deployed commits changed the server setup script
- **THEN** the notification says the setup script needs running again

### Requirement: The owner can turn it off
The owner SHALL be able to turn automatic deploy off and on with one command on the server, and to see whether it is on, what it last did and when. While it is off the server SHALL NOT deploy by itself. Deploying by hand SHALL keep working either way.

#### Scenario: Turned off
- **WHEN** automatic deploy is off and a checked commit reaches `master`
- **THEN** the server keeps running what it has until the owner deploys by hand or turns it back on

#### Scenario: Status
- **WHEN** the owner asks for the status
- **THEN** it shows on or off, the commit running, the last outcome and its time, and any commit that will not be retried

### Requirement: GitHub holds no way into the server
Automatic deploy SHALL work without any credential for the server stored outside the server, and without the server accepting a connection from GitHub.

#### Scenario: The repository's settings
- **WHEN** automatic deploy is set up and running
- **THEN** the repository has no secret, key or workflow step that can reach the server
