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

The next sync after a role is set brings that account's history, about 90 days of it. Older months can still be uploaded as CSV files; an upload that overlaps synced dates goes through with a warning.

The app does the same through `PUT /api/accounts/:id`. `docs/account-sync.md` describes the routes.

### Stopping or replacing the access

- **To stop the server reading your accounts**, disable the token on SimpleFIN's site. The next sync fails with "revoked", and nothing more is fetched. What is already stored stays.
- **To remove it from the server as well**, empty the `SIMPLEFIN_ACCESS_URL=` line in `/etc/finance.env` and run `systemctl restart finance`. Sync then does nothing, and uploads work as before.
- **To replace it**, make a new setup token on SimpleFIN's site and run `finance-simplefin-claim` again.
- **To drop one bank**, remove its connection on SimpleFIN's site, or set its accounts to `ignored`.

## Day to day

| Command | What it does |
| --- | --- |
| `ssh root@SERVER_IP finance-deploy` | Updates the server from GitHub and restarts it (takes a copy of the ledger first) |
| `ssh root@SERVER_IP finance-backup` | Copies the ledger now |
| `ssh root@SERVER_IP finance-accounts` | The synced accounts and their roles |
| `ssh root@SERVER_IP finance-simplefin-check` | What the banks return, with no amounts |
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
| `WORKERS_AI_MODEL` | Only to override the default model |
| `OLLAMA_HOST`, `OLLAMA_API_KEY`, `OLLAMA_MODEL` | Only with `LLM_PROVIDER=ollama` |
| `CORS_ORIGIN` | Only for a UI served from another origin during development |

## Running the same thing on your own computer

```bash
LEDGER_DB=./ledger.db npm start
```

Without `LEDGER_DB` the ledger is kept in memory and is gone when the server stops, as before. Without the Access settings there is no sign-in check, as before.
