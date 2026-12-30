#!/usr/bin/env bash
# Installed as /usr/local/bin/finance-deploy by deploy/setup-vultr.sh.
# Brings the finance server up to date with GitHub and restarts it. Run as root.
#
#   finance-deploy             the newest commit on the branch
#   finance-deploy <commit>    exactly that commit (its full id), which must be
#                              ahead of the one running and on the branch
#
# The ledger is copied first. If the app does not answer afterwards, the
# server goes back to the commit it was running. How it ended is the exit code:
#   0  updated and answering, or already up to date
#   1  nothing was changed (bad argument, cannot fetch, not a fast-forward)
#   3  the new commit did not start; back on the previous one and answering
#   4  the new commit did not start, and neither did the previous one
set -euo pipefail

CONF="${FINANCE_DEPLOY_CONF:-/etc/finance-deploy.conf}"
# shellcheck source=/dev/null
[[ -f "$CONF" ]] && . "$CONF"
NAME="${NAME:-finance}"
RUN_AS="${RUN_AS:-finance}"
CODE="${CODE:-/srv/$NAME}"
BRANCH="${BRANCH:-master}"
PORT="${PORT:-4010}"
BACKUP="${BACKUP:-/usr/local/bin/$NAME-backup}"
# Seconds to wait for the app to answer after a restart.
WAIT="${WAIT:-30}"

[[ "$(id -u)" -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
as_app() { sudo -u "$RUN_AS" -H "$@"; }

# With Access on, a request with no sign-in is refused with 401: that is the
# app answering.
answers() {
  local seen
  for _ in $(seq 1 "$WAIT"); do
    seen="$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$PORT/api/report" || true)"
    [[ "$seen" == "401" ]] && return 0
    sleep 1
  done
  return 1
}

install_and_restart() {
  ( cd "$CODE" && as_app npm ci --omit=dev --no-audit --no-fund --loglevel=error )
  systemctl restart "$NAME"
}

title() { as_app git -C "$CODE" log -1 --format='%h %s' "$1"; }

want="${1:-}"
before="$(as_app git -C "$CODE" rev-parse HEAD)"
as_app git -C "$CODE" fetch --quiet origin "$BRANCH" || { echo "Could not fetch from GitHub. Nothing was changed." >&2; exit 1; }
head="$(as_app git -C "$CODE" rev-parse "origin/$BRANCH")"

if [[ -n "$want" ]]; then
  [[ "$want" =~ ^[0-9a-f]{40}$ ]] || { echo "Give the commit's full id, 40 characters." >&2; exit 1; }
  as_app git -C "$CODE" cat-file -e "$want^{commit}" 2>/dev/null || { echo "There is no commit $want on $BRANCH." >&2; exit 1; }
  as_app git -C "$CODE" merge-base --is-ancestor "$want" "$head" || { echo "$want is not on $BRANCH. Nothing was changed." >&2; exit 1; }
  target="$want"
else
  target="$head"
fi

if [[ "$before" == "$target" ]]; then echo "Already up to date."; exit 0; fi
as_app git -C "$CODE" merge-base --is-ancestor "$before" "$target" || {
  echo "The server is not running a commit that $target follows, so it cannot move forward to it. Nothing was changed." >&2
  exit 1
}

"$BACKUP"
as_app git -C "$CODE" merge --quiet --ff-only "$target"
if install_and_restart && answers; then
  echo "Updated to $(title HEAD) and running."
  exit 0
fi

echo "It did not come back on $(title "$target"). Going back to $(title "$before")." >&2
as_app git -C "$CODE" reset --quiet --hard "$before"
if install_and_restart && answers; then
  echo "Back on $(title HEAD) and running." >&2
  echo "See why: journalctl -u $NAME -n 50" >&2
  exit 3
fi
echo "It did not come back on the previous commit either. See: journalctl -u $NAME -n 50" >&2
echo "The ledger was copied before the update. To see the copies: ls -t /var/backups/$NAME" >&2
exit 4
