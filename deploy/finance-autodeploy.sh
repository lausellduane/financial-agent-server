#!/usr/bin/env bash
# Installed as /usr/local/bin/finance-autodeploy by deploy/setup-vultr.sh.
# Deploys the newest commit on the branch once its Test check has passed on
# GitHub. A timer runs it every five minutes. Run as root.
#
#   finance-autodeploy status   on or off, what is running, what it last did
#   finance-autodeploy on       start deploying by itself
#   finance-autodeploy off      stop; finance-deploy by hand still works
#   finance-autodeploy run      one check now (what the timer does)
#
# It asks GitHub; GitHub is given no way in. A commit is deployed only when
# its own check has finished and passed. A commit that does not start is
# undone by finance-deploy and is not tried again.
set -euo pipefail

CONF="${FINANCE_DEPLOY_CONF:-/etc/finance-deploy.conf}"
# shellcheck source=/dev/null
[[ -f "$CONF" ]] && . "$CONF"
NAME="${NAME:-finance}"
RUN_AS="${RUN_AS:-finance}"
CODE="${CODE:-/srv/$NAME}"
BRANCH="${BRANCH:-master}"
ENVFILE="${ENVFILE:-/etc/$NAME.env}"
BACKUPS="${BACKUPS:-/var/backups/$NAME}"
# Root's own folder: the app's user cannot turn this on or clear a failed commit.
STATE="${STATE:-/var/lib/$NAME-deploy}"
DEPLOY="${DEPLOY:-/usr/local/bin/$NAME-deploy}"
# owner/name on GitHub, and the check a commit must pass.
GITHUB_REPO="${GITHUB_REPO:-}"
GITHUB_API="${GITHUB_API:-https://api.github.com}"
CHECK_NAME="${CHECK_NAME:-Test}"
# Seconds a commit may wait undeployed before the owner is told.
TELL_AFTER="${TELL_AFTER:-3600}"

[[ "$(id -u)" -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
as_app() { sudo -u "$RUN_AS" -H "$@"; }
short() { printf '%s' "${1:0:7}"; }
title() { as_app git -C "$CODE" log -1 --format='%s' "$1" 2>/dev/null || true; }
env_value() { sed -n "s/^$1=//p" "$ENVFILE" 2>/dev/null | head -1; }

mkdir -p "$STATE"
chmod 700 "$STATE"

# The last outcome, for `status` and the journal.
record() {
  printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" > "$STATE/last"
  echo "$1"
}

# One line to the phone through the ntfy on this machine. It names a commit
# and its title, never anything from the ledger. With no ntfy, the journal
# has it. The token goes to curl on its input, not on its command line.
notify() {
  local priority="$1" text="$2" url topic token
  url="$(env_value NTFY_URL)"
  topic="$(env_value NTFY_TOPIC)"
  token="$(env_value NTFY_TOKEN)"
  if [[ -z "$url" || -z "$topic" || -z "$token" ]]; then return 0; fi
  printf 'header = "Authorization: Bearer %s"\n' "$token" \
    | curl -sS -m 10 -o /dev/null -K - \
        -H "Title: Finance server" -H "Priority: $priority" \
        --data-binary "$text" "${url%/}/$topic" \
    || echo "The notification could not be sent."
}

# True the first time it is asked about this commit and this kind of news.
first_time() {
  local key="$1 $2"
  touch "$STATE/told"
  if grep -qxF "$key" "$STATE/told"; then return 1; fi
  echo "$key" >> "$STATE/told"
  return 0
}

# How long this commit has been ahead of the server, in seconds.
waited() {
  local commit="$1" since now seen=""
  now="$(date +%s)"
  since=""
  if [[ -f "$STATE/ahead" ]]; then
    read -r seen since < "$STATE/ahead" || true
    [[ "${seen:-}" == "$commit" ]] || since=""
  fi
  if [[ ! "$since" =~ ^[0-9]+$ ]]; then
    since="$now"
    printf '%s %s\n' "$commit" "$since" > "$STATE/ahead"
  fi
  echo $((now - since))
}

# passed, failed, pending or unknown, from GitHub's public list of check runs
# for the commit. Only a finished, successful run made by GitHub Actions
# passes; every run with the check's name has to.
check_of() {
  local commit="$1" body
  body="$(curl -sS -m 20 \
    -H "Accept: application/vnd.github+json" -H "User-Agent: finance-autodeploy" \
    "$GITHUB_API/repos/$GITHUB_REPO/commits/$commit/check-runs?check_name=$CHECK_NAME&per_page=100" 2>/dev/null)" \
    || { echo unknown; return 0; }
  printf '%s' "$body" | CHECK_NAME="$CHECK_NAME" node -e '
    let text = "";
    process.stdin.on("data", (chunk) => (text += chunk));
    process.stdin.on("end", () => {
      let runs;
      try {
        runs = JSON.parse(text).check_runs;
      } catch {
        runs = null;
      }
      if (!Array.isArray(runs)) return console.log("unknown");
      const mine = runs.filter(
        (run) => run && run.name === process.env.CHECK_NAME && run.app && run.app.slug === "github-actions",
      );
      if (!mine.length) return console.log("pending");
      if (mine.some((run) => run.status !== "completed")) return console.log("pending");
      console.log(mine.every((run) => run.conclusion === "success") ? "passed" : "failed");
    });
  ' 2>/dev/null || echo unknown
}

run_once() {
  [[ -f "$STATE/on" ]] || exit 0
  [[ -n "$GITHUB_REPO" ]] || { record "GITHUB_REPO is not set in $CONF, so nothing can be checked."; exit 0; }

  # One check at a time. A lock left by a crash is dropped after half an hour.
  find "$STATE" -maxdepth 1 -name lock -mmin +30 -exec rmdir {} \; 2>/dev/null || true
  mkdir "$STATE/lock" 2>/dev/null || exit 0
  trap 'rmdir "$STATE/lock" 2>/dev/null || true' EXIT

  local running head listed
  running="$(as_app git -C "$CODE" rev-parse HEAD)"
  listed="$(as_app git -C "$CODE" ls-remote origin "refs/heads/$BRANCH" 2>/dev/null || true)"
  head="${listed%%[[:space:]]*}"
  if [[ ! "$head" =~ ^[0-9a-f]{40}$ ]]; then
    echo "GitHub could not be reached to read $BRANCH."
    exit 0
  fi
  if [[ "$head" == "$running" ]]; then
    rm -f "$STATE/ahead"
    exit 0
  fi

  # A commit that did not start is left alone until a newer one arrives.
  if [[ -f "$STATE/skip" ]]; then
    if [[ "$(cat "$STATE/skip")" == "$head" ]]; then exit 0; fi
    rm -f "$STATE/skip"
  fi

  local age verdict
  age="$(waited "$head")"
  verdict="$(check_of "$head")"
  case "$verdict" in
    passed) ;;
    failed)
      record "$(short "$head") is held: its $CHECK_NAME check failed."
      if first_time "$head" held; then notify default "$(short "$head") is held: its $CHECK_NAME check failed."; fi
      exit 0
      ;;
    pending)
      echo "$(short "$head") is waiting for its $CHECK_NAME check."
      if (( age > TELL_AFTER )) && first_time "$head" waiting; then
        record "$(short "$head") has waited over an hour for its $CHECK_NAME check."
        notify default "$(short "$head") has waited over an hour for its $CHECK_NAME check, so it is not deployed."
      fi
      exit 0
      ;;
    *)
      echo "GitHub could not be reached to read the check for $(short "$head")."
      if (( age > TELL_AFTER )) && first_time "$head" unreachable; then
        record "$BRANCH has been ahead of the server for over an hour and GitHub cannot be reached."
        notify default "$BRANCH has been ahead of the server for over an hour and GitHub cannot be reached."
      fi
      exit 0
      ;;
  esac

  local code=0 output
  output="$("$DEPLOY" "$head" 2>&1)" || code=$?
  [[ -z "$output" ]] || echo "$output"
  case "$code" in
    0)
      rm -f "$STATE/ahead"
      local text extra=""
      text="Deployed $(short "$head"): $(title "$head")"
      # A deploy updates the code only. The commands in /usr/local/bin are
      # installed by the setup script, from this folder.
      if [[ -n "$(as_app git -C "$CODE" diff --name-only "$running" "$head" -- deploy/ 2>/dev/null | grep -E '\.sh$' || true)" ]]; then
        extra=" The server's own commands changed: run the setup script again."
      fi
      record "$text"
      notify default "$text$extra"
      ;;
    3)
      echo "$head" > "$STATE/skip"
      record "$(short "$head") did not start. Back on $(short "$running")."
      notify high "$(short "$head") did not start. Back on $(short "$running")."
      ;;
    4)
      echo "$head" > "$STATE/skip"
      rm -f "$STATE/on"
      local newest
      # The copies are named by date and time, so the newest by time is right.
      # shellcheck disable=SC2012
      newest="$(ls -t "$BACKUPS"/ledger-*.db.gz 2>/dev/null | head -1 || true)"
      record "Automatic deploy is off: the server did not start on $(short "$head") or $(short "$running")."
      notify high "Automatic deploy is off: the server did not start on $(short "$head") or $(short "$running"). Backup: ${newest:-none found in $BACKUPS}"
      ;;
    *)
      record "$(short "$head") could not be deployed: finance-deploy changed nothing."
      if first_time "$head" refused; then
        notify default "$(short "$head") could not be deployed. On the server: finance-autodeploy status"
      fi
      ;;
  esac
  exit 0
}

case "${1:-status}" in
  run) run_once ;;
  on)
    touch "$STATE/on"
    echo "Automatic deploy is on. The server follows $BRANCH once a commit's $CHECK_NAME check has passed."
    ;;
  off)
    rm -f "$STATE/on"
    echo "Automatic deploy is off. To deploy by hand: $NAME-deploy"
    ;;
  status)
    if [[ -f "$STATE/on" ]]; then echo "Automatic deploy: on"; else echo "Automatic deploy: off"; fi
    running="$(as_app git -C "$CODE" rev-parse HEAD 2>/dev/null || true)"
    echo "Running: $(short "$running") $(title "$running")"
    if [[ -f "$STATE/last" ]]; then echo "Last: $(cat "$STATE/last")"; else echo "Last: nothing yet"; fi
    if [[ -f "$STATE/skip" ]]; then echo "Will not retry: $(short "$(cat "$STATE/skip")") (it did not start)"; fi
    ;;
  *)
    echo 'Use "status", "on", "off" or "run".' >&2
    exit 1
    ;;
esac
