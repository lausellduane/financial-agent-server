# Proposal

## Why

Every merge is followed by the same manual step: connect to the server and run `finance-deploy`. Duane asks for "merge and deploy" together every time, so the second half adds a step and no decision. Since 2026-12-30 `master` is protected and cannot take a commit whose Test check failed, which makes `master` a safe thing for the server to follow.

## What Changes

- The server checks GitHub every five minutes. When `master` has a commit the server is not running and that commit's Test check has passed, the server deploys that commit.
- Nothing is added to GitHub: no secret, no workflow step, no inbound connection to the server. The server asks; GitHub is never given a way in.
- After a deploy the server confirms the app answers. If it does not, the server goes back to the commit it was running, and does not try the bad commit again.
- Each outcome is sent to Duane's phone through the ntfy already on the server: deployed, went back, or held because Test failed. The messages carry a commit and its title, never an amount.
- A command turns the automatic deploy off and on, and shows what it last did. `finance-deploy` by hand keeps working.
- The automatic deploy tells Duane when the deployed commits changed `deploy/setup-vultr.sh`, because the commands that script installs are not updated by a deploy.
- **BREAKING** (working rule, not code): `CLAUDE.md` says a deploy happens only when Duane says so. With this change a merge he approved deploys by itself. The rule becomes: merge only when Duane names the pull request; the deploy follows the merge.

Not in this change: deploying the UI, code scanning, browser tests, and any change to the CI workflow.

## Capabilities

### New Capabilities
- `server-deploy`: how a commit on `master` reaches the running server, what is checked before and after, what happens when it goes wrong, and what the owner is told.

### Modified Capabilities

None. There are no main specs yet; the two open changes do not cover deploying.

## Impact

- `deploy/setup-vultr.sh`: a new opt-in step that installs the check, its timer and the on/off command, and a `finance-deploy` that can deploy one named commit and step back.
- `deploy/README.md` and `CLAUDE.md`: the deploy section and the merging rule.
- A new test file for the deploy decision, driven with stand-ins for `git`, `curl` and `systemctl`. No app code changes.
- The server: one more timer. It makes at most 12 unauthenticated requests an hour to GitHub's public API, and only while `master` is ahead of the server.
- Trust: whatever is merged to `master` runs on the machine that holds the ledger, within minutes and without a second look. The protection on `master` and the security of Duane's GitHub account become the gate.
