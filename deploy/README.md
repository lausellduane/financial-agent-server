# Running the finance app on the Vultr server

The API and the web UI on the same small server that runs Heimdall and Cap Court, under one name, behind Cloudflare Access. `setup-vultr.sh` does the server side. The steps around it are below.

**Not yet run on the real server.** The script passes `shellcheck`, and the Caddy block and the service unit it writes were checked on the server with `caddy validate` and `systemd-analyze verify`. The first full run is still to come, so read what it prints.

## What you end up with

```
https://<name>  ->  Cloudflare (Access sign-in)  ->  Caddy on the server
                                                     /api/*  ->  finance service, 127.0.0.1:4010
                                                     the rest ->  the UI's files, /srv/finance-ui
```

| What | Where |
| --- | --- |
| Code | `/srv/finance` |
| Ledger | `/var/lib/finance/ledger.db` (only the `finance` user can open the folder) |
| Settings and secrets | `/etc/finance.env` (only root can read it) |
| UI files | `/srv/finance-ui` |
| Nightly copies | `/var/backups/finance`, two weeks kept |

The service runs as its own user, so a break-in through another app on the server does not reach the ledger. It listens on `127.0.0.1` only.

## 1. Point the name at the server

At Cloudflare, add an `A` record for the name to the server's address, **DNS only** (grey cloud) for now. Caddy needs to be reached directly once to get its certificate.

## 2. Run the setup

```bash
scp deploy/setup-vultr.sh root@SERVER_IP:/root/
```

```bash
ssh root@SERVER_IP bash /root/setup-vultr.sh NAME
```

To try it from a branch before the branch is merged, put `FINANCE_BRANCH=the-branch` in front of `bash`.

When it finishes, the API is running and answers `401` to everything, because Access is not filled in yet. That is on purpose: a missing setting locks the API.

## 3. Turn the Cloudflare proxy on

Once `https://NAME` shows the placeholder page with a valid certificate, switch the record to **Proxied** (orange cloud), and set the zone's SSL mode to **Full (strict)**.

Then close the way around the sign-in. Until now anyone who reaches the server directly gets the app's page (never its data). Run the setup again with one setting, and Caddy answers this name only for requests coming from Cloudflare:

```bash
ssh root@SERVER_IP 'FINANCE_CLOUDFLARE_ONLY=1 bash /root/setup-vultr.sh NAME'
```

Later runs keep that on and refresh Cloudflare's list of addresses. If the site ever answers 403 to everyone, that list has changed: run the setup again.

Renewing the certificate through the proxy is the one thing here that has not been seen working. Caddy renews about a month before expiry, so a failure shows in `journalctl -u caddy` long before anything breaks. If it does fail, the fix is a Cloudflare origin certificate in the Caddy block, which never needs renewing.

## 4. Access

In Cloudflare Zero Trust, either add the name to the Access application the app already uses, or make a new self-hosted application for it with a policy that allows only your own email. Copy the application's **AUD tag**.

On the server, fill in the first two lines of `/etc/finance.env`:

```
ACCESS_TEAM_DOMAIN=your-team
ACCESS_AUD=the-aud-tag
```

```bash
systemctl restart finance
```

The server checks the Access token on every `/api` request itself, so a request that reaches the server without going through Cloudflare is refused.

## 5. The model token

The server is too small to run a model, so it calls Workers AI over the web, with the same model as before. Make a Cloudflare API token from the **Workers AI** template, then fill in the other two lines of `/etc/finance.env` and restart:

```
CLOUDFLARE_ACCOUNT_ID=...
WORKERS_AI_API_TOKEN=...
```

As before, the model is sent merchant names and the question only, never ledger rows. Without the token, uploads and reports still work; merchants the built-in rules cannot read stay uncategorized.

## 6. The UI

Build it on your own computer, not on the server, and copy the files up. In the `financial-agent-ui` folder:

```bash
npm run export:web
```

```bash
rsync -a --delete dist/ root@SERVER_IP:/srv/finance-ui/
```

Leave `EXPO_PUBLIC_API_URL` unset, so the UI calls `/api` on its own name.

## 7. Your data

The ledger starts empty. Upload your statements again through the UI. Uploading a file twice adds nothing, so there is no harm in overlapping exports.

## Connecting the banks through SimpleFIN

The server fetches accounts through SimpleFIN Bridge, a paid read-only aggregator. Your bank sign-ins are entered on SimpleFIN's pages, never into this app or its server.

1. Subscribe at SimpleFIN Bridge and turn on two-factor sign-in for that account.
2. On its site, link each bank. Note for each one whether you were sent to the bank's own site to approve, or typed the bank password into a form.
3. On its site, create a **setup token** for a new app. It is a long line of letters and numbers, and it works once.
4. On the server, claim it. You paste the token when asked; it does not show on the screen, and neither does what it is traded for.

```bash
ssh -t root@SERVER_IP finance-simplefin-claim
```

5. See what the banks return. The output has no amounts: balances are shown only as positive or negative, and digits in descriptions are masked.

```bash
ssh root@SERVER_IP finance-simplefin-check
```

`finance-simplefin-check --history` also says how far back each account goes. Each run uses a few of SimpleFIN's 24 requests a day.

6. Say what each account is used for. The server syncs four times a day, and its first sync lists the accounts. Until an account has a role, nothing of it is stored.

```bash
ssh root@SERVER_IP finance-accounts
```

```bash
ssh root@SERVER_IP finance-accounts set 1 cash
```

The number is the one the list shows. The roles are:

| Role | For | What is stored |
| --- | --- | --- |
| `cash` | The account bills and card payments are paid from | Its transactions, and its spendable cash |
| `card` | A credit card | Its transactions, and what is owed |
| `ignored` | Anything else, such as a retirement account | Nothing |

The next sync after a role is set brings that account's history, about 90 days of it. Older months can still be uploaded as CSV files; when an upload is a statement of a synced account, the rows the sync also holds are removed, so nothing is counted twice. Blank lines and the notes under a bank's export are not stored.

The app does the same through `PUT /api/accounts/:id`. `docs/account-sync.md` describes the routes.

### Stopping or replacing the access

- **To stop the server reading your accounts**, disable the token on SimpleFIN's site. The next sync fails with "revoked", and nothing more is fetched. What is already stored stays.
- **To remove it from the server as well**, empty the `SIMPLEFIN_ACCESS_URL=` line in `/etc/finance.env` and run `systemctl restart finance`. Sync then does nothing, and uploads work as before.
- **To replace it**, make a new setup token on SimpleFIN's site and run `finance-simplefin-claim` again.
- **To drop one bank**, remove its connection on SimpleFIN's site, or set its accounts to `ignored`.

## The monthly plan

The daily alert counts only what you have confirmed. Until the app has a plan screen, the plan is kept with `finance-plan` on the server. It shows amounts, so run it yourself in a terminal you trust. It calls no model and sends nothing.

1. **See what the ledger suggests.** Suggestions need two full months of history. Each one shows the charges it came from. A charge made on a synced card is not suggested: that card's payment covers it.

   ```bash
   finance-plan suggestions
   ```

2. **Confirm or dismiss each one** by the id shown. An amount and a day can be given to change it as it goes in. A dismissed one is not suggested again.

   ```bash
   finance-plan confirm 3
   ```

   ```bash
   finance-plan confirm 4 125 12
   ```

   ```bash
   finance-plan dismiss 5
   ```

3. **Set each card's monthly payment.** Card payments are never guessed. `finance-plan cards` numbers the synced cards; give the number, the amount and the day of the month.

   ```bash
   finance-plan card 1 250 20
   ```

   For a card that is not synced, give its name and how its payment reads where it leaves the cash account. `finance-plan suggestions` shows that text for payments it has seen.

   ```bash
   finance-plan unsynced "Store Card" "STORE CARD PAYMENT" 100 19
   ```

4. **Add anything it missed**, such as a payday or a bill paid by check. The last word is the text a transaction must carry.

   ```bash
   finance-plan add income "Pay" 2500 biweekly:2026-12-04 "ACME INC"
   ```

5. **Check the result.** The first shows the month with what is paid and still due; the second shows today's alert as it would be sent, and sends nothing.

   ```bash
   finance-plan
   ```

   ```bash
   finance-plan preview
   ```

`finance-plan help` lists every command, including changing an amount (`set`), removing an item, and marking a month paid or skipped by hand.

## The daily alert on your phone

The alert is published to ntfy, a small notification server that runs on this same machine. The finance server hands it the alert over `127.0.0.1`, so the text never leaves the server to be sent. Your phone reads it from `ntfy.example.com` with a login of its own.

1. **Add a DNS record** for the ntfy name, type `A`, pointing at the server, with the proxy **off** (DNS only, grey cloud). It stays off: the ntfy app cannot pass a Cloudflare Access sign-in, so this name is guarded by ntfy's own login instead.
2. **Run the setup with the ntfy name.** It installs ntfy from ntfy's own package source, binds it to `127.0.0.1`, refuses everything without a sign-in, makes a publish-only token for the finance server and writes it to `/etc/finance.env`, caps its memory, and adds the name to Caddy.

   ```bash
   scp deploy/setup-vultr.sh root@SERVER_IP:/root/
   ```

   ```bash
   ssh root@SERVER_IP 'FINANCE_NTFY_DOMAIN=ntfy.example.com bash /root/setup-vultr.sh NAME'
   ```

   Before it finishes, the step asks ntfy for the alert topic with no sign-in, tries to publish with no sign-in, and tries to read with the finance server's token. If any of the three is allowed, it stops ntfy, switches it off and tells you; the finance server is left as it was. Later runs of the setup keep ntfy without the variable.
3. **Make the phone's login.** Sign in to the server yourself and run this. It asks you to choose a password, which does not show as you type, and then prints the topic name and the address to enter in the app.

   ```bash
   finance-ntfy-phone
   ```

4. **On the Android phone:**
   1. Install **ntfy** from Google Play or F-Droid.
   2. In the app's settings, under users, add a user for `https://ntfy.example.com` with the name `phone` and the password you chose.
   3. Tap **+** to subscribe. Enter the topic name the command printed, turn on **Use another server**, and enter `https://ntfy.example.com`.
   4. Leave **instant delivery** on for this subscription. The app then holds its own connection to your server, and nothing passes through ntfy.sh or Google. It shows a small permanent notification while it does.
   5. In Android's settings, open Apps, ntfy, Battery, and choose **Unrestricted** (on some phones: turn battery optimization off). Without this Android can put the app to sleep and the alert arrives late.
5. **Send a test.** In the app, or with the route `POST /api/alert/test`. A notification titled "Test from your finance app" should arrive within a few seconds. A test does not count as the day's alert.
6. **Check the preview** (`GET /api/alert/preview`) against your bank's site, then leave it. The alert goes out at 8:00 a.m. Eastern. `PUT /api/alert/settings` changes the time, the time zone, and whether amounts are left out of the notification.

If the server is down at 8:00, the alert goes out when it starts, unless that is after 8:00 p.m. If ntfy cannot be reached, sending is tried again each hour for the rest of that day. `docs/monthly-plan-alert.md` describes the plan, the alert's arithmetic and the routes.

**To stop the alerts**, empty the `NTFY_URL=` line in `/etc/finance.env` and run `systemctl restart finance`. The plan stays. `systemctl disable --now ntfy` switches ntfy itself off.

The exact menu names in the ntfy app can differ between versions; ntfy's own guide is at <https://docs.ntfy.sh/subscribe/phone/>.

## Deploying

A deploy brings the server to a commit on `master`: it copies the ledger, updates the code, installs what the code needs, restarts, and waits for the app to answer. If the app does not answer, the server goes back to the commit it was running. The ledger is never restored by itself; the copy is there for you.

### By hand

```bash
ssh root@SERVER_IP finance-deploy
```

It prints how it ended, and its exit code says the same:

| Code | Meaning |
| --- | --- |
| 0 | Updated and answering, or already up to date |
| 1 | Nothing was changed: GitHub could not be reached, or the commit is not one the server can move forward to |
| 3 | The new commit did not start. The server is back on the previous one and answering |
| 4 | The new commit did not start, and neither did the previous one. See `journalctl -u finance -n 50`; the copies of the ledger are in `/var/backups/finance` |

`finance-deploy <commit>` deploys exactly that commit, given by its full id. It must be on `master` and ahead of the one running.

### By itself

Run the setup once with `FINANCE_AUTODEPLOY=1` to install it. It is installed switched off.

```bash
ssh root@SERVER_IP 'FINANCE_AUTODEPLOY=1 bash /root/setup-vultr.sh money.example.com'
ssh root@SERVER_IP finance-autodeploy on
```

Every five minutes the server reads the newest commit on `master`. When that is not the commit it runs, it asks GitHub's public API for that commit's `Test` check, and deploys that commit only when the check has finished and passed. Nothing is stored in GitHub and GitHub cannot reach the server: the server asks.

| Command | What it does |
| --- | --- |
| `finance-autodeploy status` | On or off, the commit running, what it last did and when, and any commit it will not retry |
| `finance-autodeploy on` | Start deploying by itself |
| `finance-autodeploy off` | Stop. `finance-deploy` by hand still works |
| `finance-autodeploy run` | One check now, which is what the timer does |

With the daily alert set up, each outcome also goes to your phone. A message names a commit and its title and nothing from the ledger.

| Message | What happened | What to do |
| --- | --- | --- |
| "Deployed abc1234: title" | That commit is running | Nothing |
| "... The server's own commands changed: run the setup script again." | The deploy included a change to a script in `deploy/`. A deploy updates the code only; the commands in `/usr/local/bin` come from the setup script | Run the setup script again |
| "abc1234 is held: its Test check failed." | The server kept what it had. Sent once | Fix it with a new pull request, or re-run the check on GitHub |
| "abc1234 has waited over an hour for its Test check, so it is not deployed." | The check has not finished, or never started. Sent once | Look at the Actions tab |
| "master has been ahead of the server for over an hour and GitHub cannot be reached." | The server could not ask. It keeps trying. Sent once | `finance-deploy` by hand if you want it live now |
| "abc1234 did not start. Back on def5678." | The deploy was undone. That commit is not tried again; a newer one is | `journalctl -u finance -n 50`, then fix it with a new pull request |
| "Automatic deploy is off: the server did not start on abc1234 or def5678. Backup: ..." | Going back did not work either, so it stopped trying | The app is down. Read the log, and turn it back on with `finance-autodeploy on` once it runs |
| "abc1234 could not be deployed." | `finance-deploy` refused, usually because the server is on a commit that `master` does not follow | `finance-autodeploy status` |

To go back to an older commit by hand, turn automatic deploy off first, or it will move forward again:

```bash
finance-autodeploy off
sudo -u finance git -C /srv/finance reset --hard <commit>
( cd /srv/finance && sudo -u finance npm ci --omit=dev ) && systemctl restart finance
```

A change that alters the ledger in a way older code cannot read should say so in its pull request, and be deployed by hand with automatic deploy off: going back cannot undo it.

## Day to day

| Command | What it does |
| --- | --- |
| `ssh root@SERVER_IP finance-deploy` | Updates the server from GitHub and restarts it (takes a copy of the ledger first, and goes back if the app does not answer) |
| `ssh root@SERVER_IP finance-autodeploy status` | Whether the server deploys by itself, and what it last did |
| `ssh root@SERVER_IP finance-backup` | Copies the ledger now |
| `ssh root@SERVER_IP finance-accounts` | The synced accounts and their roles |
| `ssh root@SERVER_IP finance-simplefin-check` | What the banks return, with no amounts |
| `ssh root@SERVER_IP finance-plan` | This month's plan. `finance-plan help` lists the rest |
| `finance-ntfy-phone` (on the server, yourself) | Makes or keeps the phone's ntfy login and says what to enter in the app |
| `ssh root@SERVER_IP 'journalctl -u ntfy -n 30 --no-pager'` | ntfy's latest log lines |
| `ssh root@SERVER_IP 'journalctl -u finance -n 50 --no-pager'` | The latest log lines |
| `ssh root@SERVER_IP 'systemctl status finance --no-pager'` | Whether it is running, and its memory |

To restore a copy: stop the service, unzip the copy over `/var/lib/finance/ledger.db` as the `finance` user, remove `ledger.db-wal` and `ledger.db-shm` if they are there, and start the service.

## Settings

The server reads these from its environment. On the hosted server the first six are set by the service and the rest live in `/etc/finance.env`.

| Name | What it does |
| --- | --- |
| `PORT`, `HOST` | Where it listens. `HOST=127.0.0.1` keeps it behind the proxy |
| `LEDGER_DB` | The SQLite file for the ledger. Unset, the ledger is in memory |
| `ACCESS_REQUIRED` | `1` refuses every request while the two Access values are unset |
| `LLM_PROVIDER` | `workers-ai` or `ollama` (the default) |
| `NODE_ENV` | `production` on the server |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | The Cloudflare Access team and application the sign-in must come from |
| `CLOUDFLARE_ACCOUNT_ID`, `WORKERS_AI_API_TOKEN` | For Workers AI. The token is a secret |
| `SIMPLEFIN_ACCESS_URL` | The SimpleFIN access, a secret. Written by `finance-simplefin-claim`, never by hand |
| `NTFY_URL`, `NTFY_TOPIC`, `NTFY_TOKEN` | Where the daily alert is published. The address must be on this machine. The token is a secret. Written by the setup script |
| `ALERT_CLICK_URL` | The page a tap on the notification opens. Written by the setup script |
| `WORKERS_AI_MODEL` | Only to override the default model |
| `OLLAMA_HOST`, `OLLAMA_API_KEY`, `OLLAMA_MODEL` | Only with `LLM_PROVIDER=ollama` |
| `CORS_ORIGIN` | Only for a UI served from another origin during development |

## Running the same thing on your own computer

```bash
LEDGER_DB=./ledger.db npm start
```

Without `LEDGER_DB` the ledger is kept in memory and is gone when the server stops, as before. Without the Access settings there is no sign-in check, as before.
