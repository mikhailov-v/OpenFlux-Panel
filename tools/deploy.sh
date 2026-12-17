#!/bin/bash
# Build the release of the committed HEAD, copy it to a device over SSH and install it there.
#
#   tools/deploy.sh [--no-build] USER@HOST [install-release.sh options]
#   tools/deploy.sh admin@192.0.2.10 --port 8080 --listen 0.0.0.0 --origin http://192.0.2.10:8080
#
# On the device: verifies the release, backs up ROOT/data of an existing installation to
# /root/openflux-data-<time>.tgz (the panel is stopped for the snapshot, nodes keep running),
# installs, and keeps the three latest backups and only this deploy directory.
# The sudo password of USER is read once (from the terminal, or the first line of stdin) and
# passed to the device on the SSH connection's stdin: never in arguments, files or logs.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
usage() { sed -n '4,5s/^#   //p' "$0" >&2; exit 2; }
BUILD=true
[[ ${1:-} == --no-build ]] && { BUILD=false; shift; }
[[ $# -ge 1 && $1 != -* ]] || usage
HOST=$1; shift

if [[ $BUILD == true ]]; then npm run --silent release:prepare; fi
installer/install-release.sh --check >/dev/null
REVISION=$(git rev-parse HEAD)
grep -q "\"revision\":\"$REVISION\"" release/BUILD.json ||
  { echo "release/ was not built from HEAD $REVISION; run without --no-build" >&2; exit 2; }
DIR="openflux-deploy-${REVISION:0:7}"

if [[ -t 0 ]]; then read -rsp "sudo password for $HOST: " PASSWORD; echo >&2; else IFS= read -r PASSWORD || true; fi

echo "Copying release ${REVISION:0:7} to $HOST:~/$DIR" >&2
tar -c installer release | ssh -o BatchMode=yes "$HOST" \
  "rm -rf ~/$DIR && mkdir -m 700 ~/$DIR && tar -x -C ~/$DIR"

# The remote script reads the password from its stdin; install options arrive as quoted arguments.
REMOTE=$(cat <<'SCRIPT'
set -euo pipefail
IFS= read -r PASSWORD || true
S() { printf '%s\n' "$PASSWORD" | sudo -S -p '' "$@"; }
DIR=$1; shift
cd ~/"$DIR"
./installer/install-release.sh --check
if S test -f /etc/openflux-panel-v2.conf; then
  ROOT=$(S head -n 1 /etc/openflux-panel-v2.conf)
  BACKUP=/root/openflux-data-$(date +%Y%m%d-%H%M%S).tgz
  # A consistent SQLite snapshot needs the panel stopped; start it again at once so that an
  # installer failure before its own switch-over does not leave the panel down.
  S systemctl stop openflux-panel-v2
  trap 'S systemctl start openflux-panel-v2' EXIT
  S tar -C "$ROOT" -czf "$BACKUP" data
  S chmod 600 "$BACKUP"
  S systemctl start openflux-panel-v2
  trap - EXIT
  echo "Backup: $BACKUP"
fi
S ./installer/install-release.sh "$@"
S sh -c 'ls -1t /root/openflux-data-*.tgz 2>/dev/null | tail -n +4 | xargs -r rm -f --'
for old in ~/openflux-deploy-*; do [[ $old == ~/"$DIR" ]] || rm -rf -- "$old"; done
echo "Active nodes: $(systemctl list-units 'openflux-node-v2@*' --state=active --no-legend | wc -l)"
SCRIPT
)
printf '%s\n' "$PASSWORD" | ssh -o BatchMode=yes "$HOST" "bash -c $(printf '%q' "$REMOTE") deploy $(printf '%q ' "$DIR" "$@")"
