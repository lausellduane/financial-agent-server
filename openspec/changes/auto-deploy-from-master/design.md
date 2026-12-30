# Design

## Context

See proposal.md for the motivation.

- The app runs from `/srv/finance`, a checkout of `master` owned by the user `finance`, as the systemd service `finance`.
- `finance-deploy`, written by `deploy/setup-vultr.sh`, already does most of a deploy: fetch, fast-forward only, `finance-backup`, `npm ci --omit=dev`, restart, then wait up to 30 seconds for the app to answer 401 on its local address. On failure it prints how to go back and exits 1. It does not go back by itself.
- A daily backup timer exists; ntfy runs on the same machine, and the app's own alert publishes to it at a local address with a token kept in `/etc/finance.env`.
- The repository is public. `master` requires the Test check, for admins too, and refuses force pushes (set on 2026-12-30). CI runs Test on every push to `master`, so each merge commit gets its own check about 25 seconds after the merge.
- The commands in `/usr/local/bin` are written by the setup script, not by a deploy. A deploy updates only `/srv/finance`.

## Goals / Non-Goals

**Goals:**
- A merge reaches the server with no further step, only after its own Test check passed.
- A commit that does not start costs minutes, not an outage until someone notices.
- The owner hears about every outcome on the phone, and can stop it with one command.

**Non-Goals:**
- Deploying the UI's files, or the other services on the machine.
- Restoring the ledger automatically.
- Re-running the setup script automatically.
- Any change to what CI tests.

## Decisions

**1. The server pulls; GitHub does not push.**
A timer on the server asks GitHub what `master` is. The alternative, a workflow step that connects to the server, needs a key for the finance server stored as a repository secret and the server's SSH reachable from GitHub's runners. Pulling needs neither. The cost is a delay of up to five minutes, which does not matter here.

**2. Two questions to GitHub, both without a token.**
`git ls-remote origin master` gives the head commit; it is the same request the deploy already makes and has no hourly limit that matters. Only when the head differs from what is running does the server ask the public API for that commit's check runs, filtered to the name `Test`. Unauthenticated, that API allows 60 requests an hour per address; one every five minutes while `master` is ahead is 12. A token would lift the limit but would be one more secret to keep, for nothing.

A check counts only when it is named `Test`, was made by GitHub Actions, is completed and concluded `success`. Anything else is "not yet" or "held".

**3. Deploy the commit that was checked.**
`finance-deploy` gains an optional commit argument and fast-forwards to exactly that commit. Without it, it behaves as today. This closes the gap where a second merge lands between the check and the fetch.

**4. Going back is code only.**
On a failed start: fast-forward is undone with a reset of the checkout to the commit that was running, `npm ci` again, restart, and the same answer check. The failed commit's id is written to a small state file so the next check skips it; a newer head clears it.

The ledger is not restored. A new commit may have run a migration before failing; migrations so far only add tables and columns, which older code ignores. If the previous commit does not answer either, the server stops trying: automatic deploy turns itself off and the notification names the backup taken before the deploy. Restoring is a decision for a person, because it discards whatever synced since.

**5. One script, installed by the setup script, decides and acts.**
`finance-autodeploy` lives in `/usr/local/bin` like the other commands, with a systemd service and a timer (every five minutes, with a random delay of up to a minute). It runs as root because restarting the service needs it; git and npm still run as `finance`.

The alternative was to keep the decision in the repository's TypeScript and call it from the timer. That would have freshly fetched code deciding, as root, whether to deploy itself. The installed script is the same one until the owner re-runs the setup script.

State is a few small files: whether it is on, the last outcome and its time, the commit not to retry, and which news has been sent already. `finance-autodeploy on|off|status` reads and writes them.

As built: the state is in `/var/lib/finance-deploy/`, owned by root, not under `/var/lib/finance/`. That folder belongs to the app's user, which could then have turned automatic deploy on or cleared a failed commit. Both commands are files in the repository (`deploy/finance-deploy.sh`, `deploy/finance-autodeploy.sh`) that the setup script copies into `/usr/local/bin`, with this server's choices in `/etc/finance-deploy.conf`, instead of text inside the setup script. That is what lets the tests run them. They are still the same installed copies until the setup script is run again.

**6. Notifications go through the local ntfy, from the script.**
The script reads the ntfy address, topic and token from `/etc/finance.env` the way `finance-ntfy-phone` already does, and publishes with `curl`. It does not go through the app, which may be the thing that is down. Messages:

- "Deployed abc1234: <commit title>" (default priority)
- "abc1234 did not start. Back on def5678." (high)
- "abc1234 is held: its Test check failed." (default, once per commit)
- "master has been ahead of the server for over an hour and GitHub cannot be reached." (default, once per commit)
- "Automatic deploy is off: the server did not start on abc1234 or def5678. Backup: <path>." (high)

As built there are two more: "abc1234 has waited over an hour for its Test check, so it is not deployed." for a check that never finishes or never starts, and "abc1234 could not be deployed." when `finance-deploy` refuses. The token is given to `curl` on its input, so it is not visible in the machine's list of running commands.

When the deployed range touches a script in `deploy/`, the first message ends "The server's own commands changed: run the setup script again." Commit titles are public already; no figure from the ledger is ever in a message. With no ntfy configured the script logs and carries on.

**7. Opt-in at setup.**
The setup script installs the pieces only when run with `FINANCE_AUTODEPLOY=1`, and later runs keep the choice, the same pattern as `FINANCE_NTFY_DOMAIN`. Automatic deploy starts in the off state after install and the script says how to turn it on, so installing it and trusting it are two steps.

**8. Tests without a server.**
A root test file runs the script with a temporary directory in front of `PATH` holding stand-ins for `git`, `curl`, `sudo`, `systemctl`, `npm` and `finance-backup`, and checks what it would do for each case in the spec: nothing new, check running, check failed, GitHub unreachable, deploy, failed start then back, both fail, turned off, and a retry of a failed commit. The script takes its paths from variables so the test can point them at the temporary directory. `shellcheck` is run on the generated scripts by hand, as it was for the others; CI does not have it.

## Risks / Trade-offs

- [A bad merge runs on the machine that holds the ledger within minutes] → `master` cannot take a commit without a passing Test check or by force push; pull requests are merged only on Duane's word. The remaining gate is the GitHub account itself: two-factor sign-in on it is assumed and is worth confirming before turning this on.
- [A commit starts but is wrong in a way the answer check does not see] → Same as today's manual deploy. `finance-autodeploy off` and a revert pull request are the way back; the notification makes the deploy visible when it happens.
- [A restart interrupts a sync or the 8:00 alert] → A sync that is cut short is recorded as failed and the next one fetches the same days again; the alert has a catch-up at start. Deploys are rare next to the 5-minute check.
- [GitHub's public API changes its limit or shape] → The server then deploys nothing and says so after an hour; deploying by hand still works.
- [A migration that older code cannot live with] → Going back fails, automatic deploy turns itself off, and the owner is told where the backup is. Destructive migrations should say so in their pull request and be deployed by hand with automatic deploy off.
- [The setup script changes and nobody re-runs it] → The deploy notification says so.

## Migration Plan

1. Merge the build and deploy it by hand, as now.
2. Re-run the setup script with `FINANCE_AUTODEPLOY=1`. Automatic deploy is installed and off.
3. Turn it on. Prove it with a harmless pull request: merge, and watch the notification arrive and the server change commit.
4. Prove the way back on a private copy of the checkout, not on the live service.
5. Change `CLAUDE.md` and `deploy/README.md` in the same pull request as the build, so the rule and the behaviour change together.

To undo: `finance-autodeploy off` stops it at once; disabling the timer removes it.

## Open Questions

None. Duane confirmed on 2026-12-30 that "held" and "ahead for an hour" are sent as notifications.
