#!/usr/bin/env bash
#
# Puts the finance server and its web UI on the Vultr server that already runs
# Heimdall and Cap Court. Run as root, on the server:
#
#   bash setup-vultr.sh money.example.com
#
# It needs what Heimdall's setup-server.sh already put there: Node, Caddy,
# git and sqlite3. deploy/README.md has the steps around this script (the
# name, Cloudflare Access, the model token, the UI).
#
# What it sets up:
#   - a user of its own, `finance`, so the other apps on this server cannot
#     read the ledger, and the ledger's folder, /var/lib/finance, closed to
#     everyone else;
#   - the code in /srv/finance, and a service, `finance`, that keeps it
#     running on 127.0.0.1 only;
#   - /etc/finance.env for the Access settings and the model token. Until the
#     Access settings are filled in, the API answers 401 to everything;
#   - HTTPS for the name through the Caddy that is already there: /api goes
#     to the service, everything else is the UI's files in /srv/finance-ui;
#   - a copy of the ledger each night, two weeks kept, in /var/backups/finance;
#   - `finance-deploy`, which brings the code up to date and restarts, and
#     goes back to the commit before if the app does not answer.
#
# Safe to run again. Run it again if Heimdall's setup-server.sh is ever run
# again: that rewrites Caddy's file, and this puts the finance part back.
#
# To try a branch before it is merged: FINANCE_BRANCH=feat/x bash setup-vultr.sh NAME
#
# For the daily alert, run it with FINANCE_NTFY_DOMAIN=ntfy.example.com. That
# installs ntfy from ntfy's own package source, on 127.0.0.1 only, refusing
# everything without a sign-in; gives the finance server a publish-only token
# in /etc/finance.env; caps its memory; adds the name to Caddy; and installs
# `finance-ntfy-phone`, which you run yourself to make the phone's login. The
# step stops ntfy and fails if the alert topic can be read or written without
# a sign-in. Later runs keep ntfy without the variable.
#
# For deploys with no one connecting, run it with FINANCE_AUTODEPLOY=1. That
# installs `finance-autodeploy` and a timer that checks GitHub every five
# minutes. It is installed switched off: `finance-autodeploy on` starts it.
# Later runs keep it, and keep whether it is on.
#
# Once the name is proxied through Cloudflare, run it again with
# FINANCE_CLOUDFLARE_ONLY=1. Caddy then answers this name only for requests that
# come from Cloudflare's own addresses, so nobody can reach the server around the
# Access sign-in. Later runs keep that on (FINANCE_CLOUDFLARE_ONLY=0 turns it
# off) and fetch Cloudflare's current list of addresses each time.

set -euo pipefail

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
fail() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || fail "run this as root."
DOMAIN="${1:-}"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]] || fail "say the name the app will have, e.g.: setup-vultr.sh money.example.com"
for tool in node npm git caddy sqlite3 curl; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed. This server should have been set up with Heimdall's setup-server.sh first."
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || fail "Node $(node -v) is too old: the ledger needs Node 22.13 or newer."

NAME="finance"
RUN_AS="finance"
REPO="${FINANCE_REPO:-https://github.com/lausellduane/financial-agent-server.git}"
BRANCH="${FINANCE_BRANCH:-master}"
PORT="${FINANCE_PORT:-4010}"
code="/srv/$NAME"
ui="/srv/$NAME-ui"
data="/var/lib/$NAME"
backups="/var/backups/$NAME"
envfile="/etc/$NAME.env"
caddyfile="/etc/caddy/Caddyfile"
as_app() { sudo -u "$RUN_AS" -H "$@"; }

listening="$(ss -ltnH "sport = :$PORT" 2>/dev/null || true)"
if [[ -n "$listening" ]] && ! systemctl is-active --quiet "$NAME"; then
  fail "something else is already listening on port $PORT. Pick another: FINANCE_PORT=4011 bash setup-vultr.sh $DOMAIN"
fi

say "A user and a closed folder for the ledger"
if ! id "$RUN_AS" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "/home/$RUN_AS" --shell /usr/sbin/nologin "$RUN_AS"
fi
install -d -o "$RUN_AS" -g "$RUN_AS" -m 700 "$data"
install -d -o "$RUN_AS" -g "$RUN_AS" -m 755 "$code"
note "$data (only $RUN_AS can open it)"

say "The code"
if [[ -d "$code/.git" ]]; then
  as_app git -C "$code" fetch --quiet origin "$BRANCH"
  as_app git -C "$code" checkout --quiet "$BRANCH"
  as_app git -C "$code" merge --quiet --ff-only "origin/$BRANCH"
else
  as_app git clone --quiet --branch "$BRANCH" "$REPO" "$code"
fi
# Only what the server needs to run: no test tools.
( cd "$code" && as_app npm ci --omit=dev --no-audit --no-fund --loglevel=error )
note "$code at $(as_app git -C "$code" log -1 --format='%h %s')"

say "Settings"
if [[ ! -f "$envfile" ]]; then
  cat > "$envfile" <<ENV
# Read by the finance service. Only root can read this file.
# After a change: systemctl restart $NAME

# Cloudflare Access. Until both are filled in, the API answers 401 to everything.
# ACCESS_TEAM_DOMAIN is the team name (your-team) or https://your-team.cloudflareaccess.com
# ACCESS_AUD is the AUD tag of the Access application that covers $DOMAIN
ACCESS_TEAM_DOMAIN=
ACCESS_AUD=

# Workers AI, for the merchants and questions the built-in rules cannot read.
# The token should be allowed to run Workers AI and nothing else.
CLOUDFLARE_ACCOUNT_ID=
WORKERS_AI_API_TOKEN=
ENV
  note "Made $envfile, with nothing filled in yet."
else
  note "Kept $envfile as it is."
fi
if ! grep -q '^SIMPLEFIN_ACCESS_URL=' "$envfile"; then
  cat >> "$envfile" <<ENV

# SimpleFIN, for fetching accounts from the banks. Do not type this in by hand:
# run  $NAME-simplefin-claim  with a setup token, and it fills this in.
SIMPLEFIN_ACCESS_URL=
ENV
fi
chown root:root "$envfile"
chmod 600 "$envfile"

say "The service"
cat > "/etc/systemd/system/$NAME.service" <<UNIT
[Unit]
Description=Finance server
After=network-online.target
Wants=network-online.target

[Service]
User=$RUN_AS
Group=$RUN_AS
WorkingDirectory=$code
ExecStart=/usr/bin/node --import tsx server.ts
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=$PORT
Environment=LEDGER_DB=$data/ledger.db
Environment=LLM_PROVIDER=workers-ai
# A missing Access setting must lock the API, not open it.
Environment=ACCESS_REQUIRED=1
EnvironmentFile=$envfile
Restart=always
RestartSec=3
# New files are for this user only.
UMask=0077
# It can do nothing as root, sees no home folders, and can write only to its ledger folder.
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=$data
# Cap Court's speech model needs most of this server's memory. This must never take it.
MemoryMax=400M

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$NAME" >/dev/null 2>&1
systemctl restart "$NAME"

# 401 with no token means it is up and asking for a sign-in. Anything else is wrong.
locked_check() {
  local code_seen=""
  for _ in $(seq 1 30); do
    code_seen="$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$PORT/api/report" || true)"
    [[ "$code_seen" == "401" ]] && return 0
    [[ "$code_seen" == "200" ]] && return 2
    sleep 1
  done
  return 1
}
set +e; locked_check; state=$?; set -e
if [[ $state -eq 2 ]]; then
  systemctl disable --now "$NAME" >/dev/null 2>&1
  fail "the API answers without a sign-in, so it was stopped and not given a public name."
elif [[ $state -ne 0 ]]; then
  fail "the service did not start. See: journalctl -u $NAME -n 50"
fi
note "$NAME is running on 127.0.0.1:$PORT, and refuses requests that carry no sign-in."

say "A place for the UI"
install -d -o root -g root -m 755 "$ui"
if [[ ! -f "$ui/index.html" ]]; then
  cat > "$ui/index.html" <<'HTML'
<!doctype html><meta charset="utf-8"><title>Finance</title>
<p style="font-family:sans-serif">The server is running. The UI has not been uploaded yet.</p>
HTML
  note "$ui has a placeholder page until the UI is uploaded (deploy/README.md says how)."
else
  note "$ui already has the UI."
fi

say "HTTPS for $DOMAIN"
# Keep the Cloudflare-only rule if an earlier run put it there.
cloudflare_only="${FINANCE_CLOUDFLARE_ONLY:-}"
if [[ -z "$cloudflare_only" ]] && grep -q "^# $NAME-setup: cloudflare only" "$caddyfile"; then
  cloudflare_only=1
fi
outside_rule=""
outside_mark=""
if [[ "$cloudflare_only" == "1" ]]; then
  outside_mark="# $NAME-setup: cloudflare only"
  ranges="$(curl -fsS -m 20 https://www.cloudflare.com/ips-v4; echo; curl -fsS -m 20 https://www.cloudflare.com/ips-v6)" \
    || fail "could not fetch Cloudflare's list of addresses, so Caddy's file was left as it was."
  ranges="$(printf '%s\n' "$ranges" | grep -E '^[0-9a-fA-F:.]+/[0-9]{1,3}$' | tr '\n' ' ')"
  [[ "$(wc -w <<<"$ranges")" -ge 10 ]] || fail "Cloudflare's list of addresses came back too short to trust, so Caddy's file was left as it was."
  outside_rule="	@outside not remote_ip ${ranges% }
	handle @outside {
		respond \"Forbidden\" 403
	}"
fi
cp -p "$caddyfile" "$caddyfile.before-$NAME"
if grep -q "^# $NAME-setup: begin" "$caddyfile"; then
  sed -i "/^# $NAME-setup: begin/,/^# $NAME-setup: end/d" "$caddyfile"
fi
# One blank line, then this app's part.
sed -i -e :a -e '/^\n*$/{$d;N;ba' -e '}' "$caddyfile"
cat >> "$caddyfile" <<CADDY

# $NAME-setup: begin (written by financial-agent-server's deploy/setup-vultr.sh)
$outside_mark
$DOMAIN {
	encode gzip
$outside_rule
	handle {
		handle /api/* {
			reverse_proxy 127.0.0.1:$PORT
		}
		handle {
			root * $ui
			try_files {path} /index.html
			file_server
		}
	}
}
# $NAME-setup: end
CADDY
if caddy validate --config "$caddyfile" >/dev/null 2>&1; then
  systemctl reload caddy
  rm -f "$caddyfile.before-$NAME"
  note "Caddy will get the certificate itself, once the name points here."
  if [[ "$cloudflare_only" == "1" ]]; then
    note "This name answers only requests that come through Cloudflare."
  fi
else
  mv "$caddyfile.before-$NAME" "$caddyfile"
  fail "Caddy would not take the new part, so its file was put back as it was."
fi

say "A copy each night"
cat > "/usr/local/bin/$NAME-backup" <<BACKUP
#!/usr/bin/env bash
# Written by financial-agent-server's deploy/setup-vultr.sh. Copies the ledger.
set -euo pipefail
install -d -m 700 "$backups"
[[ -f "$data/ledger.db" ]] || exit 0
# SQLite's own backup is safe while the server is writing. It runs as the
# ledger's user, so no helper file is left behind that the server cannot write.
scratch="\$(sudo -u "$RUN_AS" mktemp -d)"
trap 'rm -rf "\$scratch"' EXIT
sudo -u "$RUN_AS" sqlite3 "$data/ledger.db" ".backup '\$scratch/ledger.db'"
out="$backups/ledger-\$(date +%Y-%m-%d_%H%M).db.gz"
gzip -c "\$scratch/ledger.db" > "\$out"
chmod 600 "\$out"
find "$backups" -name 'ledger-*.db.gz' -mtime +14 -delete
BACKUP
chmod 755 "/usr/local/bin/$NAME-backup"
cat > "/etc/systemd/system/$NAME-backup.service" <<UNIT
[Unit]
Description=Copy the finance ledger

[Service]
Type=oneshot
ExecStart=/usr/local/bin/$NAME-backup
UNIT
cat > "/etc/systemd/system/$NAME-backup.timer" <<UNIT
[Unit]
Description=Copy the finance ledger each night

[Timer]
OnCalendar=*-*-* 03:35:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now "$NAME-backup.timer" >/dev/null 2>&1
"/usr/local/bin/$NAME-backup"
note "Kept in $backups, on this same server, for two weeks. Vultr's own backups cover losing the server."

say "The update command"
# Both deploy commands are the repository's own files, copied here. They read
# this server's choices from one small file.
slug="$(printf '%s' "$REPO" | sed -E 's#^https://github\.com/##; s#\.git$##')"
cat > "/etc/$NAME-deploy.conf" <<CONF
# Written by financial-agent-server's deploy/setup-vultr.sh. Read by
# $NAME-deploy and $NAME-autodeploy.
NAME="$NAME"
RUN_AS="$RUN_AS"
CODE="$code"
BRANCH="$BRANCH"
PORT="$PORT"
ENVFILE="$envfile"
BACKUPS="$backups"
GITHUB_REPO="$slug"
CONF
chmod 644 "/etc/$NAME-deploy.conf"
install -m 755 -o root -g root "$code/deploy/finance-deploy.sh" "/usr/local/bin/$NAME-deploy"
note "$NAME-deploy"

# ---- Automatic deploy ----
# Asked for with FINANCE_AUTODEPLOY=1. Later runs keep it, and keep whether it
# is on. It is installed switched off.
autodeploy_timer="/etc/systemd/system/$NAME-autodeploy.timer"
if [[ "${FINANCE_AUTODEPLOY:-}" == "1" || -f "$autodeploy_timer" ]]; then
  say "Automatic deploy"
  [[ "$slug" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "automatic deploy needs the code to come from GitHub; FINANCE_REPO is $REPO."
  install -m 755 -o root -g root "$code/deploy/finance-autodeploy.sh" "/usr/local/bin/$NAME-autodeploy"
  install -d -o root -g root -m 700 "/var/lib/$NAME-deploy"
  cat > "/etc/systemd/system/$NAME-autodeploy.service" <<UNIT
[Unit]
Description=Deploy the finance server when $BRANCH has a checked commit
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/$NAME-autodeploy run
UNIT
  cat > "$autodeploy_timer" <<UNIT
[Unit]
Description=Check $BRANCH for the finance server every five minutes

[Timer]
OnCalendar=*:0/5
RandomizedDelaySec=60

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now "$NAME-autodeploy.timer" >/dev/null 2>&1
  note "$("/usr/local/bin/$NAME-autodeploy" status | head -1)"
  note "To turn it on or off: $NAME-autodeploy on   /   $NAME-autodeploy off"
fi

say "The SimpleFIN commands"
cat > "/usr/local/bin/$NAME-simplefin-claim" <<CLAIM
#!/usr/bin/env bash
# Written by financial-agent-server's deploy/setup-vultr.sh.
# Trades a SimpleFIN setup token for the access the server fetches with, and
# saves it in $envfile. Neither is shown on the screen. Run as root.
set -euo pipefail
[[ \$EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
if grep -Eq '^SIMPLEFIN_ACCESS_URL=.+' "$envfile"; then
  echo "A SimpleFIN access is already saved. A new claim replaces it."
  read -r -p "Replace it? Type yes to go on: " answer
  [[ "\$answer" == "yes" ]] || { echo "Left as it was."; exit 0; }
fi
read -r -s -p "Paste the SimpleFIN setup token and press Enter (it will not show): " token
echo
[[ -n "\$token" ]] || { echo "No token was given." >&2; exit 1; }
# A token can be claimed once. If this step fails, the message says why.
access="\$(cd "$code" && printf '%s' "\$token" | sudo -u "$RUN_AS" -H node --import tsx scripts/simplefin-claim.ts)"
unset token
# Only a plain https address goes into the settings file: no spaces, quotes
# or backslashes, which the service would misread.
plain='^https://[A-Za-z0-9._~%:@/+=!*,;()&\$-]+\$'
if [[ ! "\$access" =~ \$plain ]]; then
  unset access
  echo "SimpleFIN returned something this command cannot save, so nothing was saved." >&2
  echo "The token is now used up. Make a new setup token at SimpleFIN and tell Claude what happened." >&2
  exit 1
fi
tmp="\$(mktemp)"
chmod 600 "\$tmp"
grep -v '^SIMPLEFIN_ACCESS_URL=' "$envfile" > "\$tmp" || true
printf 'SIMPLEFIN_ACCESS_URL=%s\\n' "\$access" >> "\$tmp"
unset access
install -m 600 -o root -g root "\$tmp" "$envfile"
rm -f "\$tmp"
systemctl restart "$NAME"
echo "Claimed and saved. To see what the banks return: $NAME-simplefin-check"
CLAIM
chmod 755 "/usr/local/bin/$NAME-simplefin-claim"
cat > "/usr/local/bin/$NAME-simplefin-check" <<CHECK
#!/usr/bin/env bash
# Written by financial-agent-server's deploy/setup-vultr.sh.
# Shows what SimpleFIN returns for the linked accounts, with no amounts.
#   $NAME-simplefin-check              the last 30 days
#   $NAME-simplefin-check --balances   accounts and balances only
#   $NAME-simplefin-check --history    also how far back each account goes
# Each run uses a few of SimpleFIN's 24 requests a day. Run as root.
set -euo pipefail
[[ \$EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
access="\$(sed -n 's/^SIMPLEFIN_ACCESS_URL=//p' "$envfile" | head -1)"
[[ -n "\$access" ]] || { echo "No SimpleFIN access is saved yet. Run: $NAME-simplefin-claim" >&2; exit 1; }
cd "$code"
printf '%s' "\$access" | sudo -u "$RUN_AS" -H node --import tsx scripts/simplefin-check.ts "\$@"
CHECK
chmod 755 "/usr/local/bin/$NAME-simplefin-check"
cat > "/usr/local/bin/$NAME-accounts" <<ACCOUNTS
#!/usr/bin/env bash
# Written by financial-agent-server's deploy/setup-vultr.sh.
# Lists the synced accounts, and sets what each is used for. Shows no amounts.
#   $NAME-accounts                      the accounts, numbered
#   $NAME-accounts set 2 card           account 2 is a card
#   $NAME-accounts set 3 ignored        store nothing from account 3
# Roles are cash, card and ignored. Run as root.
set -euo pipefail
[[ \$EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
cd "$code"
sudo -u "$RUN_AS" -H env LEDGER_DB="$data/ledger.db" node --import tsx scripts/accounts.ts "\$@"
ACCOUNTS
chmod 755 "/usr/local/bin/$NAME-accounts"
cat > "/usr/local/bin/$NAME-plan" <<PLAN
#!/usr/bin/env bash
# Written by financial-agent-server's deploy/setup-vultr.sh.
# The monthly plan: review suggestions, set card payments, add and change
# items, and see today's alert without sending it. It shows amounts.
#   $NAME-plan                 this month's plan
#   $NAME-plan suggestions     what the ledger suggests
#   $NAME-plan help            every command
# Run as root.
set -euo pipefail
[[ \$EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
cd "$code"
sudo -u "$RUN_AS" -H env LEDGER_DB="$data/ledger.db" node --import tsx scripts/plan.ts "\$@"
PLAN
chmod 755 "/usr/local/bin/$NAME-plan"
note "$NAME-simplefin-claim, $NAME-simplefin-check, $NAME-accounts and $NAME-plan"

# ---- ntfy, for the daily alert ----
# Asked for with FINANCE_NTFY_DOMAIN=ntfy.example.com. Later runs keep it.
ntfy_domain="${FINANCE_NTFY_DOMAIN:-}"
if [[ -z "$ntfy_domain" ]]; then
  ntfy_domain="$(sed -n "s/^# $NAME-ntfy-setup: begin \(.*\)$/\1/p" "$caddyfile" | head -1)"
fi
if [[ -n "$ntfy_domain" ]]; then
  say "Alerts: ntfy at $ntfy_domain"
  [[ "$ntfy_domain" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]] || fail "FINANCE_NTFY_DOMAIN is not a host name."
  [[ "$ntfy_domain" != "$DOMAIN" ]] || fail "ntfy needs its own name, not the app's."
  ntfy_port="${FINANCE_NTFY_PORT:-2586}"
  ntfy_conf="/etc/ntfy/server.yml"
  ntfy_local="http://127.0.0.1:$ntfy_port"

  if ! command -v ntfy >/dev/null 2>&1; then
    # ntfy's own package source, as its install page gives it.
    mkdir -p /etc/apt/keyrings
    curl -fsSL -m 60 -o /etc/apt/keyrings/ntfy.gpg https://archive.ntfy.sh/apt/keyring.gpg \
      || fail "could not fetch ntfy's signing key."
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/ntfy.gpg] https://archive.ntfy.sh/apt stable main" \
      > /etc/apt/sources.list.d/ntfy.list
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ntfy >/dev/null
    note "Installed ntfy $(ntfy --version 2>/dev/null | head -1 | awk '{print $NF}')."
  fi
  if ! systemctl is-active --quiet ntfy; then
    busy="$(ss -ltnH "sport = :$ntfy_port" 2>/dev/null || true)"
    [[ -z "$busy" ]] || fail "something else is already listening on port $ntfy_port. Pick another: FINANCE_NTFY_PORT=2587"
  fi

  # The topic and the publish token are made once and kept. Neither is shown.
  env_value() { sed -n "s/^$1=//p" "$envfile" | head -1; }
  set_env() {
    if grep -q "^$1=" "$envfile"; then sed -i "s|^$1=.*|$1=$2|" "$envfile"; else printf '%s=%s\n' "$1" "$2" >> "$envfile"; fi
  }
  random_text() { LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom | head -c "$1" || true; }
  ntfy_topic="$(env_value NTFY_TOPIC)"
  [[ "$ntfy_topic" =~ ^[-_A-Za-z0-9]{8,64}$ ]] || ntfy_topic="money-$(random_text 12)"
  ntfy_token="$(env_value NTFY_TOKEN)"
  [[ "$ntfy_token" =~ ^tk_[a-z0-9]{29}$ ]] || ntfy_token="tk_$(random_text 29)"
  # The publishing user signs in with its token only. Its password is random
  # and thrown away; ntfy just needs one to exist.
  publisher_hash="$(caddy hash-password --plaintext "$(random_text 40)")"

  mkdir -p /etc/ntfy
  ( umask 077
    cat > "$ntfy_conf.new" <<NTFY
# Written by financial-agent-server's deploy/setup-vultr.sh. A later run
# rewrites it.
base-url: "https://$ntfy_domain"
# Reached only through Caddy, and by the finance server on this machine.
listen-http: "127.0.0.1:$ntfy_port"
behind-proxy: true
cache-file: "/var/cache/ntfy/cache.db"
auth-file: "/var/lib/ntfy/user.db"
# Nobody reads or writes anything without a sign-in.
auth-default-access: "deny-all"
# The finance server may publish to the one topic and read nothing.
auth-users:
  - "$NAME-publisher:$publisher_hash:user"
auth-access:
  - "$NAME-publisher:$ntfy_topic:wo"
auth-tokens:
  - "$NAME-publisher:$ntfy_token:finance server"
NTFY
  )
  mv "$ntfy_conf.new" "$ntfy_conf"
  if id ntfy >/dev/null 2>&1; then chown root:ntfy "$ntfy_conf"; chmod 640 "$ntfy_conf"; else chmod 600 "$ntfy_conf"; fi

  # ntfy is small. The cap is so it can never take what Cap Court needs.
  mkdir -p /etc/systemd/system/ntfy.service.d
  cat > /etc/systemd/system/ntfy.service.d/$NAME.conf <<'OVERRIDE'
[Service]
MemoryMax=128M
Restart=always
RestartSec=3
OVERRIDE
  systemd-analyze verify ntfy.service >/dev/null 2>&1 || note "systemd-analyze had remarks about ntfy.service; see: systemd-analyze verify ntfy.service"
  systemctl daemon-reload
  systemctl enable ntfy >/dev/null 2>&1
  systemctl restart ntfy
  ready=""
  for _ in $(seq 1 20); do
    if curl -fsS -m 3 "$ntfy_local/v1/health" >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  [[ -n "$ready" ]] || fail "ntfy did not start. See: journalctl -u ntfy -n 30"

  # The step does not finish if the topic can be read or written without a
  # sign-in, or if the finance server's token can read it. ntfy is stopped
  # rather than left open.
  ntfy_code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" || true; }
  refuse_open() {
    systemctl disable --now ntfy >/dev/null 2>&1 || true
    fail "$1 ntfy was stopped and switched off. Nothing was changed for the finance server."
  }
  code_read="$(ntfy_code "$ntfy_local/$ntfy_topic/json?poll=1")"
  [[ "$code_read" == "401" || "$code_read" == "403" ]] \
    || refuse_open "a request with no sign-in could read the alert topic (ntfy answered $code_read)."
  code_write="$(ntfy_code -X POST -H 'Content-Type: application/json' -d "{\"topic\":\"$ntfy_topic\",\"message\":\"check\"}" "$ntfy_local/")"
  [[ "$code_write" == "401" || "$code_write" == "403" ]] \
    || refuse_open "a request with no sign-in could publish to the alert topic (ntfy answered $code_write)."
  code_token="$(ntfy_code -H "Authorization: Bearer $ntfy_token" "$ntfy_local/$ntfy_topic/json?poll=1")"
  [[ "$code_token" == "401" || "$code_token" == "403" ]] \
    || refuse_open "the finance server's token could read the alert topic (ntfy answered $code_token), and it must only publish."
  note "ntfy runs on 127.0.0.1:$ntfy_port. With no sign-in it refuses reading ($code_read) and publishing ($code_write)."

  # HTTPS for the phone. This name is not behind Cloudflare Access: the phone
  # app cannot pass that sign-in. ntfy's own login guards it.
  cp -p "$caddyfile" "$caddyfile.before-$NAME-ntfy"
  if grep -q "^# $NAME-ntfy-setup: begin" "$caddyfile"; then
    sed -i "/^# $NAME-ntfy-setup: begin/,/^# $NAME-ntfy-setup: end/d" "$caddyfile"
  fi
  sed -i -e :a -e '/^\n*$/{$d;N;ba' -e '}' "$caddyfile"
  cat >> "$caddyfile" <<CADDY

# $NAME-ntfy-setup: begin $ntfy_domain
$ntfy_domain {
	reverse_proxy 127.0.0.1:$ntfy_port
}
# $NAME-ntfy-setup: end
CADDY
  if caddy validate --config "$caddyfile" >/dev/null 2>&1; then
    systemctl reload caddy
    rm -f "$caddyfile.before-$NAME-ntfy"
  else
    mv "$caddyfile.before-$NAME-ntfy" "$caddyfile"
    fail "Caddy would not take the ntfy part, so its file was put back as it was."
  fi

  # Only now does the finance server learn where to publish.
  if ! grep -q '^NTFY_URL=' "$envfile"; then
    printf '\n# The daily alert. Written by setup-vultr.sh; the token is the finance server'"'"'s own.\n' >> "$envfile"
  fi
  set_env NTFY_URL "$ntfy_local"
  set_env NTFY_TOPIC "$ntfy_topic"
  set_env NTFY_TOKEN "$ntfy_token"
  set_env ALERT_CLICK_URL "https://$DOMAIN/"
  chmod 600 "$envfile"
  systemctl restart "$NAME"

  cat > "/usr/local/bin/$NAME-ntfy-phone" <<PHONE
#!/usr/bin/env bash
# Written by financial-agent-server's deploy/setup-vultr.sh.
# Makes the login the phone uses to read the alerts, and says what to enter in
# the ntfy app. It asks for a password: choose one and keep it. Run as root.
set -euo pipefail
[[ \$EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
topic="\$(sed -n 's/^NTFY_TOPIC=//p' "$envfile" | head -1)"
[[ -n "\$topic" ]] || { echo "ntfy is not set up yet. Run setup-vultr.sh with FINANCE_NTFY_DOMAIN." >&2; exit 1; }
if ntfy user list 2>&1 | grep -q "user phone "; then
  echo "The login 'phone' already exists. To change its password: ntfy user change-pass phone"
else
  echo "Choose a password for the phone's login."
  ntfy user add phone
fi
# The phone may read the one topic and nothing else.
ntfy access phone "\$topic" ro
echo
echo "In the ntfy app on the phone:"
echo "  1. Subscribe to topic:  \$topic"
echo "  2. Use another server:  https://$ntfy_domain"
echo "  3. Sign in as:          phone   (the password you just chose)"
PHONE
  chmod 755 "/usr/local/bin/$NAME-ntfy-phone"
  note "The finance server publishes to it. For the phone's login: $NAME-ntfy-phone"
fi

say "Done"
note "The app:       https://$DOMAIN"
note "Settings:      $envfile   (then: systemctl restart $NAME)"
note "Its log:       journalctl -u $NAME -n 50"
if grep -Eq '^ACCESS_TEAM_DOMAIN=.+' "$envfile" && grep -Eq '^ACCESS_AUD=.+' "$envfile"; then
  note "Access is filled in. A request needs a valid Access sign-in."
else
  note "Access is NOT filled in yet, so the API refuses everything. deploy/README.md, step 4."
fi
if grep -Eq '^SIMPLEFIN_ACCESS_URL=.+' "$envfile"; then :; else
  note "SimpleFIN is not connected yet. When you have a setup token: $NAME-simplefin-claim"
fi
if [[ -n "$ntfy_domain" ]]; then
  note "Alerts:        https://$ntfy_domain   (phone steps: deploy/README.md)"
else
  note "The daily alert is not set up. To add it: FINANCE_NTFY_DOMAIN=ntfy.example.com bash setup-vultr.sh $DOMAIN"
fi
if [[ -f "$autodeploy_timer" ]]; then
  note "Deploys:       $("/usr/local/bin/$NAME-autodeploy" status | head -1)"
else
  note "Deploys are by hand ($NAME-deploy). For automatic ones: FINANCE_AUTODEPLOY=1 bash setup-vultr.sh $DOMAIN"
fi
if grep -Eq '^WORKERS_AI_API_TOKEN=.+' "$envfile"; then :; else
  note "The model token is not filled in yet. Uploads still work; rows the rules cannot read stay uncategorized."
fi
