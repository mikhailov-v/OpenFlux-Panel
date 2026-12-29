#!/bin/bash
# Install a prebuilt OpenFlux panel.
# The panel and its nodes run as the system user "openflux"; the actions that need root go
# through a socket-activated helper only that user's group can reach.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
HERE=$(cd -- "$(dirname -- "$0")" && pwd)
# The Node.js the panel runs on, with the npm it bundles: the lockfile must be written by that npm,
# or `npm ci` below rejects it. The SHA-256 come from nodejs.org/dist/vVERSION/SHASUMS256.txt.
# tools/package.mjs and server/tests/runtime.test.ts read these lines.
NODE_VERSION=26.15.0
NODE_SHA256_ARM64=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af
NODE_SHA256_X64=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
NPM_VERSION=11.21.3
USER_NAME=openflux GROUP_NAME=openflux
ROOT=/var/lib/openflux-panel BUNDLE= EXPECTED= PORT=18084 LISTEN=127.0.0.1 ORIGIN=
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) echo 'The panel runs as the system user openflux; drop --user' >&2; exit 2;;
    --root) ROOT=${2:?}; shift 2;;
    --bundle) BUNDLE=${2:?}; shift 2;;
    --sha256) EXPECTED=${2:?}; shift 2;;
    --port) PORT=${2:?}; shift 2;;
    --listen) LISTEN=${2:?}; shift 2;;
    --origin) ORIGIN=${2:?}; shift 2;;
    *) echo 'Usage: sudo installer/install.sh --bundle FILE --sha256 HASH [--root /var/lib/openflux-panel] [--port 18084] [--listen IPv4 --origin http://HOST:PORT]' >&2; exit 2;;
  esac
done
[[ $EUID == 0 ]] || { echo 'Run installer with sudo' >&2; exit 2; }
[[ "$ROOT" =~ ^/[A-Za-z0-9_./-]+$ && "$ROOT" != / && "$ROOT" != /usr && "$ROOT" != /etc && "$ROOT" != /var && "$ROOT" != /var/lib ]] || { echo 'Use a dedicated absolute directory without spaces' >&2; exit 2; }
# The services see neither /home nor /root.
[[ "$ROOT" != /home && "$ROOT" != /home/* && "$ROOT" != /root && "$ROOT" != /root/* ]] || { echo 'Install outside /home and /root, for example /var/lib/openflux-panel' >&2; exit 2; }
[[ "$(realpath -m "$ROOT")" == "$(realpath -ms "$ROOT")" ]] || { echo 'Symlinks in installation path are not allowed' >&2; exit 2; }
ROOT=$(realpath -ms "$ROOT")
[[ "$PORT" =~ ^[1-9][0-9]{3,4}$ && "$PORT" -ge 1024 && "$PORT" -le 65535 ]] || exit 2
[[ "$LISTEN" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || exit 2
IFS=. read -r -a octets <<< "$LISTEN"
for octet in "${octets[@]}"; do [[ $((10#$octet)) -le 255 ]] || exit 2; done
[[ -z "$ORIGIN" || "$ORIGIN" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || exit 2
[[ "$LISTEN" == 127.0.0.1 || -n "$ORIGIN" ]] || { echo 'LAN access requires --origin' >&2; exit 2; }
[[ "$EXPECTED" =~ ^[a-f0-9]{64}$ && -f "$BUNDLE" ]] || { echo 'Bundle and SHA256 are required' >&2; exit 2; }
BUNDLE=$(realpath -e "$BUNDLE")
[[ $(sha256sum "$BUNDLE" | cut -d' ' -f1) == "$EXPECTED" ]] || { echo 'Bundle checksum mismatch' >&2; exit 2; }
[[ -d /run/systemd/system ]] || { echo 'systemd is required' >&2; exit 2; }
. /etc/os-release
case "${ID:-} ${ID_LIKE:-}" in *debian*|*ubuntu*) ;; *) echo 'Supported systems: Debian/Ubuntu/Armbian' >&2; exit 2;; esac
case $(uname -m) in
  aarch64) ARCH=arm64; NODE_SHA=$NODE_SHA256_ARM64;;
  x86_64) ARCH=x64; NODE_SHA=$NODE_SHA256_X64;;
  *) echo 'Supported architectures: arm64/amd64' >&2; exit 2;;
esac
install -d -o root -g root -m 700 /run/openflux-panel-installer
exec 9>/run/openflux-panel-installer/lock
flock -n 9 || { echo 'Another panel installation is running' >&2; exit 2; }
TEMP=$(mktemp -d /tmp/openflux-panel-install.XXXXXX)
OWN_STAGE=
CREATED_ROOT=false
cleanup() {
  [[ -z "$OWN_STAGE" ]] || runuser -u "$USER_NAME" -- rm -rf -- "$OWN_STAGE"
  rm -rf -- "$TEMP"
  # A failed fresh installation or migration leaves no half-made directory behind.
  [[ "$CREATED_ROOT" != true ]] || rm -rf -- "$ROOT"
}
trap cleanup EXIT
# Validate archive paths and types before installation changes.
tar -tzf "$BUNDLE" > "$TEMP/entries"
tar -tvzf "$BUNDLE" > "$TEMP/types"
while IFS= read -r name; do
  [[ "$name" =~ ^[A-Za-z0-9_./-]+$ && "$name" != /* && "/$name/" != *'/../'* && "/$name/" != *'/./'* ]] || exit 2
  case "$name" in dist|dist/*|package.json|package-lock.json|BUILD.json) ;; *) exit 2;; esac
done < "$TEMP/entries"
[[ $(awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d" {n++} END{print n+0}' "$TEMP/types") == 0 ]] || exit 2
[[ ! -L /etc/openflux-panel.conf ]] || exit 2
if [[ -f /etc/openflux-panel.conf ]]; then
  mapfile -t previous_config < /etc/openflux-panel.conf
  [[ ${previous_config[0]:-} == "$ROOT" && ${previous_config[1]:-} == "$USER_NAME" ]] || { echo "An installation at ${previous_config[0]:-?} (user ${previous_config[1]:-?}) already exists" >&2; exit 2; }
fi
if [[ -e /etc/openflux-panel-v2.conf || -e /etc/systemd/system/openflux-panel-v2.service ]]; then
  echo 'Обнаружена панель со старыми именами служб. Обновление не поддерживается. Используйте чистую систему.' >&2
  exit 2
fi
if [[ ! -f /etc/openflux-panel.conf ]] && systemctl cat openflux-panel.service >/dev/null 2>&1; then
  echo 'Служба openflux-panel.service уже существует без конфигурации панели. Установка остановлена.' >&2
  exit 2
fi
if ! getent passwd "$USER_NAME" >/dev/null; then
  useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin \
    --comment 'OpenFlux panel' "$USER_NAME"
fi
USER_ID=$(id -u "$USER_NAME")
[[ "$USER_ID" != 0 && $(id -gn "$USER_NAME") == "$GROUP_NAME" ]] || { echo "User $USER_NAME exists with another group" >&2; exit 2; }
if [[ -e "$ROOT" ]]; then
  [[ -d "$ROOT" && ! -L "$ROOT" && $(stat -c %u "$ROOT") == "$USER_ID" ]] || exit 2
else
  install -d -o "$USER_NAME" -g "$GROUP_NAME" -m 700 "$ROOT"
  CREATED_ROOT=true
fi
AVAILABLE=$(df -Pk "$ROOT" | awk 'NR==2 {print $4}')
[[ "$AVAILABLE" -ge 524288 ]] || { echo 'At least 512 MiB free space is required' >&2; exit 2; }
install_dependencies() {
  local package
  local -a missing=() browser=()
  # The Node.js build from nodejs.org needs libatomic1, which a minimal system lacks.
  for package in curl ca-certificates xz-utils iptables iproute2 libatomic1; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed' || missing+=("$package")
  done
  for package in chromium xvfb fonts-liberation; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed' || browser+=("$package")
  done
  if (( ${#missing[@]} + ${#browser[@]} )); then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    # Some Ubuntu repositories only offer a Snap launcher, which cannot run in this service.
    if (( ${#browser[@]} )); then
      if LC_ALL=C apt-cache policy chromium | grep -E '^  Candidate: [0-9]' >/dev/null; then
        missing+=("${browser[@]}")
      else
        echo 'В репозиториях нет пакета chromium. Вход в MAX через браузер будет недоступен.' >&2
      fi
    fi
    if (( ${#missing[@]} )); then
      apt-get install -y --no-install-recommends "${missing[@]}"
    fi
  fi
}
install_dependencies
NODE_NAME=node-v$NODE_VERSION-linux-$ARCH
runuser -u "$USER_NAME" -- mkdir -p "$ROOT/runtime" "$ROOT/app/releases"
runuser -u "$USER_NAME" -- chmod 700 "$ROOT/runtime" "$ROOT/app" "$ROOT/app/releases"
if [[ ! -x "$ROOT/runtime/$NODE_NAME/bin/node" ]]; then
  curl -fsSL --max-time 180 "https://nodejs.org/dist/v$NODE_VERSION/$NODE_NAME.tar.xz" -o "$TEMP/node.tar.xz"
  [[ $(sha256sum "$TEMP/node.tar.xz" | cut -d' ' -f1) == "$NODE_SHA" ]] || { echo 'Node.js checksum mismatch' >&2; exit 2; }
  chmod 755 "$TEMP"; chmod 644 "$TEMP/node.tar.xz"
  runuser -u "$USER_NAME" -- tar -xf "$TEMP/node.tar.xz" -C "$ROOT/runtime" --no-same-owner
fi
NODE=$ROOT/runtime/$NODE_NAME/bin/node
NPM=$ROOT/runtime/$NODE_NAME/bin/npm
[[ $(runuser -u "$USER_NAME" -- env PATH="$ROOT/runtime/$NODE_NAME/bin:/usr/bin:/bin" "$NPM" --version) == "$NPM_VERSION" ]] || { echo "Node.js $NODE_VERSION does not bundle npm $NPM_VERSION" >&2; exit 2; }
# Build identifier is extracted as data, never sourced as shell code.
tar -xOzf "$BUNDLE" BUILD.json > "$TEMP/BUILD.json"
chmod 755 "$TEMP"; chmod 644 "$TEMP/BUILD.json"
REVISION=$(runuser -u "$USER_NAME" -- "$NODE" -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1])); if(b.format!==1||b.node_major!==Number(process.argv[2])||!/^[a-f0-9]{40}$/.test(b.revision))process.exit(2);process.stdout.write(b.revision)' "$TEMP/BUILD.json" "${NODE_VERSION%%.*}")
[[ "$REVISION" =~ ^[a-f0-9]{40}$ ]] || exit 2
RELEASE=$ROOT/app/releases/$REVISION-${EXPECTED:0:12}
if [[ ! -d "$RELEASE" ]]; then
  STAGE=$ROOT/app/releases/.partial-$REVISION-$$
  runuser -u "$USER_NAME" -- mkdir -m 700 "$STAGE"
  OWN_STAGE=$STAGE
  cp "$BUNDLE" "$TEMP/panel.tar.gz"; chmod 755 "$TEMP"; chmod 644 "$TEMP/panel.tar.gz"
  runuser -u "$USER_NAME" -- tar -xzf "$TEMP/panel.tar.gz" -C "$STAGE" --no-same-owner --no-same-permissions
  # A registry connection can stall even after headers arrive. Bound the whole
  # install as well as individual fetches; this is before stopping the old panel.
  # The system user has no home directory: npm keeps its cache in the stage and it goes with it.
  if ! timeout --signal=TERM --kill-after=10s 300s runuser -u "$USER_NAME" -- env PATH="$ROOT/runtime/$NODE_NAME/bin:/usr/bin:/bin" npm_config_cache="$STAGE/.npm-cache" "$NPM" ci --prefix "$STAGE" --omit=dev --ignore-scripts --no-audit --no-fund --fetch-timeout=30000 --fetch-retries=1; then
    echo 'Dependency installation failed or exceeded 5 minutes; retry the installer. Existing panel has not been stopped.' >&2
    exit 1
  fi
  runuser -u "$USER_NAME" -- rm -rf -- "$STAGE/.npm-cache"

  [[ -f "$STAGE/dist/server/main.js" && -f "$STAGE/dist/web/index.html" ]] || exit 2
  runuser -u "$USER_NAME" -- mv "$STAGE" "$RELEASE"
  OWN_STAGE=
fi
# Stamp the root-owned updater from the verified archive, never from writable app files.
VERSION=$(tar -xOzf "$BUNDLE" package.json | sed -nE 's/^  "version": "([0-9]+\.[0-9]+\.[0-9]+)",$/\1/p')
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
sed "s/^current=@VERSION@$/current=$VERSION/" "$HERE/panel-update" > "$TEMP/panel-update"
# Root-owned launcher, config and helpers.
HELPER_SOCKET=openflux-panel-helper.socket
BROWSER_SOCKET=openflux-max-browser.socket
BUILDER_SOCKET=openflux-engine-builder.socket
FILES=(/etc/openflux-panel.conf /usr/local/libexec/openflux-panel-node /usr/local/sbin/openflux-panel-ctl /etc/systemd/system/openflux-panel.service /etc/systemd/system/openflux-node@.service /usr/local/sbin/openflux-panel-l3 /etc/systemd/system/openflux-panel-l3.service /etc/systemd/system/openflux-panel-l3.timer /usr/local/libexec/openflux-panel-helper "/etc/systemd/system/$HELPER_SOCKET" /etc/systemd/system/openflux-panel-helper@.service /usr/local/libexec/openflux-max-browser "/etc/systemd/system/$BROWSER_SOCKET" /etc/systemd/system/openflux-max-browser@.service /usr/local/libexec/openflux-engine-builder "/etc/systemd/system/$BUILDER_SOCKET" /etc/systemd/system/openflux-engine-builder@.service /usr/local/libexec/openflux-panel-update /usr/local/sbin/openflux-panel-uninstall)
for i in "${!FILES[@]}"; do [[ ! -e ${FILES[$i]} ]] || cp -a "${FILES[$i]}" "$TEMP/old-$i"; done
OLD_LINK=$(readlink "$ROOT/app/current" || true)
OLD_ACTIVE=$(systemctl is-active openflux-panel.service || true)
OLD_ENABLED=$(systemctl is-enabled openflux-panel.service 2>/dev/null || true)
OLD_SOCKET=$(systemctl is-enabled "$HELPER_SOCKET" 2>/dev/null || true)
OLD_BROWSER_SOCKET=$(systemctl is-enabled "$BROWSER_SOCKET" 2>/dev/null || true)
OLD_BUILDER_SOCKET=$(systemctl is-enabled "$BUILDER_SOCKET" 2>/dev/null || true)
COMMITTED=false
DATABASE_READY=false
DATABASE_PRESENT=false
rollback() {
  if [[ "$COMMITTED" != true ]]; then
    systemctl disable --now openflux-panel.service >/dev/null 2>&1 || true
    systemctl disable --now "$HELPER_SOCKET" >/dev/null 2>&1 || true
    systemctl disable --now "$BROWSER_SOCKET" >/dev/null 2>&1 || true
    systemctl disable --now "$BUILDER_SOCKET" >/dev/null 2>&1 || true
    if [[ "$DATABASE_READY" == true ]]; then
      runuser -u "$USER_NAME" -- rm -f -- "$ROOT/data/panel.sqlite3" "$ROOT/data/panel.sqlite3-journal" "$ROOT/data/panel.sqlite3-wal" "$ROOT/data/panel.sqlite3-shm"
      if [[ "$DATABASE_PRESENT" == true ]]; then
        runuser -u "$USER_NAME" -- cp "$TEMP/database/before.sqlite3" "$ROOT/data/panel.sqlite3"
        runuser -u "$USER_NAME" -- chmod 600 "$ROOT/data/panel.sqlite3"
      fi
    fi
    for i in "${!FILES[@]}"; do
      if [[ -e "$TEMP/old-$i" ]]; then cp -a "$TEMP/old-$i" "${FILES[$i]}"; else rm -f -- "${FILES[$i]}"; fi
    done
    if [[ -n "$OLD_LINK" ]]; then runuser -u "$USER_NAME" -- ln -sfn "$OLD_LINK" "$ROOT/app/current"; else runuser -u "$USER_NAME" -- rm -f -- "$ROOT/app/current"; fi
    systemctl daemon-reload
    [[ "$OLD_SOCKET" != enabled ]] || systemctl enable --now "$HELPER_SOCKET" >/dev/null 2>&1
    [[ "$OLD_BROWSER_SOCKET" != enabled ]] || systemctl enable --now "$BROWSER_SOCKET" >/dev/null 2>&1
    [[ "$OLD_BUILDER_SOCKET" != enabled ]] || systemctl enable --now "$BUILDER_SOCKET" >/dev/null 2>&1
    [[ "$OLD_ENABLED" != enabled ]] || systemctl enable openflux-panel.service >/dev/null 2>&1
    [[ "$OLD_ACTIVE" != active ]] || systemctl start openflux-panel.service
  fi
  cleanup
}
trap rollback EXIT
# Stop before taking a consistent SQLite snapshot: rolling back files alone cannot
# start an older application after the new one has migrated the database schema.
[[ ! -L "$ROOT/data" && ! -L "$ROOT/data/panel.sqlite3" ]] || exit 2
if [[ -f /etc/systemd/system/openflux-panel.service ]]; then systemctl stop openflux-panel.service; fi
if [[ ${OPENFLUX_BACKUP:-} == yes ]]; then
  archive=$(mktemp /root/openflux-data-XXXXXXXX.tgz)
  runuser -u "$USER_NAME" -- tar -C "$ROOT" -czf - data > "$archive"
  echo "Резервная копия: $archive"
fi
if [[ -f "$ROOT/data/panel.sqlite3" ]]; then
  install -d -o "$USER_NAME" -g "$GROUP_NAME" -m 700 "$TEMP/database"
  runuser -u "$USER_NAME" -- "$NODE" --input-type=module -e '
    import { DatabaseSync, backup } from "node:sqlite";
    import { chmodSync } from "node:fs";
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    try { await backup(db, process.argv[2]); chmodSync(process.argv[2], 0o600); }
    finally { db.close(); }
  ' "$ROOT/data/panel.sqlite3" "$TEMP/database/before.sqlite3"
  DATABASE_PRESENT=true
fi
DATABASE_READY=true
printf '%s\n%s\n' "$ROOT" "$USER_NAME" > "$TEMP/config"
install -o root -g root -m 644 "$TEMP/config" /etc/openflux-panel.conf
install -d -m 755 /usr/local/libexec
install -o root -g root -m 755 "$HERE/node-launcher" /usr/local/libexec/openflux-panel-node
install -o root -g root -m 755 "$HERE/panel-ctl" /usr/local/sbin/openflux-panel-ctl
install -o root -g root -m 755 "$HERE/l3-ctl" /usr/local/sbin/openflux-panel-l3
install -o root -g root -m 755 "$HERE/panel-uninstall" /usr/local/sbin/openflux-panel-uninstall
install -o root -g root -m 755 "$TEMP/panel-update" /usr/local/libexec/openflux-panel-update
install -o root -g root -m 755 "$HERE/root-helper" /usr/local/libexec/openflux-panel-helper
install -o root -g root -m 755 "$HERE/max-browser" /usr/local/libexec/openflux-max-browser
install -o root -g root -m 755 "$HERE/engine-builder" /usr/local/libexec/openflux-engine-builder
cat > "$TEMP/helper.socket" <<UNIT
[Unit]
Description=OpenFlux panel root helper
[Socket]
ListenStream=/run/openflux-panel/helper.sock
SocketUser=root
SocketGroup=$GROUP_NAME
SocketMode=0660
DirectoryMode=0755
Accept=yes
MaxConnections=16
[Install]
WantedBy=sockets.target
UNIT
cat > "$TEMP/helper.service" <<'UNIT'
[Unit]
Description=OpenFlux panel root helper request
CollectMode=inactive-or-failed
[Service]
ExecStart=/usr/local/libexec/openflux-panel-helper
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=90
PrivateTmp=yes
UNIT
# The MAX sign-in browser: a connection to the socket starts one, the panel's group alone may connect,
# and one browser runs at a time. It runs as a temporary user that cannot read the installation.
cat > "$TEMP/browser.socket" <<UNIT
[Unit]
Description=OpenFlux MAX sign-in browser
[Socket]
ListenStream=/run/openflux-panel/max-browser.sock
SocketUser=root
SocketGroup=$GROUP_NAME
SocketMode=0660
DirectoryMode=0755
Accept=yes
MaxConnections=1
[Install]
WantedBy=sockets.target
UNIT
cat > "$TEMP/browser.service" <<UNIT
[Unit]
Description=OpenFlux MAX sign-in browser session
CollectMode=inactive-or-failed
[Service]
ExecStart=/usr/local/libexec/openflux-max-browser
StandardInput=socket
StandardOutput=socket
StandardError=journal
DynamicUser=yes
# The panel's session lasts ten minutes; the browser cannot outlive it by much.
RuntimeMaxSec=900
# Its own limit: a heavy page stops the browser, never the panel.
MemoryMax=640M
TasksMax=512
InaccessiblePaths=-$ROOT
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
# Chromium's sandbox puts its renderers in user, PID and network namespaces.
RestrictNamespaces=user pid net
RestrictRealtime=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
UMask=0077
UNIT
cat > "$TEMP/builder.socket" <<UNIT
[Unit]
Description=OpenFlux local compiler
[Socket]
ListenStream=/run/openflux-panel/engine-builder.sock
SocketUser=root
SocketGroup=$GROUP_NAME
SocketMode=0660
DirectoryMode=0755
Accept=yes
MaxConnections=1
[Install]
WantedBy=sockets.target
UNIT
cat > "$TEMP/builder.service" <<UNIT
[Unit]
Description=OpenFlux experimental engine build
CollectMode=inactive-or-failed
[Service]
ExecStart=/usr/local/libexec/openflux-engine-builder
StandardInput=socket
StandardOutput=socket
StandardError=journal
DynamicUser=yes
InaccessiblePaths=-$ROOT
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictNamespaces=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RuntimeMaxSec=3600
MemoryMax=640M
CPUQuota=100%
Nice=15
TasksMax=128
UMask=0077
UNIT
cat > "$TEMP/panel.service" <<UNIT
[Unit]
Description=OpenFlux TypeScript panel
After=network-online.target
Wants=network-online.target
[Service]
User=$USER_NAME
Group=$GROUP_NAME
WorkingDirectory=$ROOT
Environment=PANEL_STATE_ROOT=$ROOT
Environment=PANEL_WEB_UPDATE=$ROOT
Environment=PANEL_PORT=$PORT
Environment=PANEL_HOST=$LISTEN
Environment=PANEL_ORIGIN=$ORIGIN
Environment=PATH=$ROOT/runtime/$NODE_NAME/bin:/usr/bin:/bin
ExecStart=$NODE $ROOT/app/current/dist/server/main.js
Restart=on-failure
RestartSec=5
MemoryMax=384M
# The panel writes only its installation and reaches root only through the helper socket.
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ReadWritePaths=$ROOT
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
cat > "$TEMP/node.service" <<UNIT
[Unit]
Description=OpenFlux managed node %i
After=network-online.target openflux-panel-l3.service
Wants=network-online.target
[Service]
User=$USER_NAME
Group=$GROUP_NAME
ExecStart=/usr/local/libexec/openflux-panel-node %i
Restart=on-failure
RestartSec=5
TimeoutStopSec=20
# A node uses about 50 MB. A leaking engine is restarted alone instead of taking the memory of the
# board; Go collects garbage harder before that. Swap counts too: on Armbian it is compressed RAM.
MemoryMax=256M
MemorySwapMax=64M
Environment=GOMEMLIMIT=224MiB
AmbientCapabilities=CAP_NET_RAW
CapabilityBoundingSet=CAP_NET_RAW
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
# Of the installation the engine sees its own node directory, the engines and the account files.
ProtectSystem=strict
ProtectHome=yes
TemporaryFileSystem=$ROOT
BindPaths=$ROOT/data/nodes/%i
BindReadOnlyPaths=$ROOT/runtime/engines -$ROOT/data/accounts
RuntimeDirectory=openflux-node/%i
RuntimeDirectoryMode=0700
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
# L3 mode sends through raw IPv4 sockets; the launcher asks the kernel for the route (netlink).
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
cat > "$TEMP/l3.service" <<'UNIT'
[Unit]
Description=OpenFlux panel IPv4 L3 RST preparation
After=network-online.target
Wants=network-online.target
Before=openflux-node@.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/openflux-panel-l3 apply
[Install]
WantedBy=multi-user.target
UNIT
cat > "$TEMP/l3.timer" <<'UNIT'
[Unit]
Description=Recheck OpenFlux L3 after route/firewall changes
[Timer]
OnBootSec=30
OnUnitInactiveSec=30
Unit=openflux-panel-l3.service
[Install]
WantedBy=timers.target
UNIT
install -o root -g root -m 644 "$TEMP/l3.service" /etc/systemd/system/openflux-panel-l3.service
install -o root -g root -m 644 "$TEMP/l3.timer" /etc/systemd/system/openflux-panel-l3.timer
install -o root -g root -m 644 "$TEMP/panel.service" /etc/systemd/system/openflux-panel.service
install -o root -g root -m 644 "$TEMP/node.service" /etc/systemd/system/openflux-node@.service
install -o root -g root -m 644 "$TEMP/helper.socket" "/etc/systemd/system/$HELPER_SOCKET"
install -o root -g root -m 644 "$TEMP/helper.service" /etc/systemd/system/openflux-panel-helper@.service
install -o root -g root -m 644 "$TEMP/browser.socket" "/etc/systemd/system/$BROWSER_SOCKET"
install -o root -g root -m 644 "$TEMP/builder.socket" "/etc/systemd/system/$BUILDER_SOCKET"
install -o root -g root -m 644 "$TEMP/browser.service" /etc/systemd/system/openflux-max-browser@.service
install -o root -g root -m 644 "$TEMP/builder.service" /etc/systemd/system/openflux-engine-builder@.service
runuser -u "$USER_NAME" -- ln -sfn "$RELEASE" "$ROOT/app/.current-new"
runuser -u "$USER_NAME" -- mv -Tf "$ROOT/app/.current-new" "$ROOT/app/current"
systemd-analyze verify /etc/systemd/system/openflux-panel.service /etc/systemd/system/openflux-node@.service "/etc/systemd/system/$HELPER_SOCKET" "/etc/systemd/system/$BROWSER_SOCKET" "/etc/systemd/system/$BUILDER_SOCKET" /etc/systemd/system/openflux-engine-builder@.service
systemctl daemon-reload
systemctl enable "$HELPER_SOCKET"
systemctl restart "$HELPER_SOCKET"
systemctl enable "$BROWSER_SOCKET"
systemctl enable "$BUILDER_SOCKET"
systemctl restart "$BROWSER_SOCKET"
systemctl restart "$BUILDER_SOCKET"
systemctl enable --now openflux-panel.service
systemctl restart openflux-panel.service
HEALTH_HOST=${ORIGIN#*://}
[[ -n "$HEALTH_HOST" ]] || HEALTH_HOST=127.0.0.1:$PORT
OK=false
for _ in {1..30}; do
  PID=$(systemctl show openflux-panel.service -p MainPID --value)
  if [[ "$PID" =~ ^[1-9][0-9]*$ ]] && curl -fs --max-time 2 -H "Host: ${HEALTH_HOST}" "http://${LISTEN/0.0.0.0/127.0.0.1}:$PORT/api/health" | grep -Eq "\"pid\":$PID[},]"; then OK=true; break; fi
  sleep 1
done
[[ "$OK" == true && $(systemctl is-active openflux-panel.service) == active ]] || { echo 'Health check failed; restoring previous service' >&2; exit 1; }
COMMITTED=true
CREATED_ROOT=false
# Keep the new release, the one it replaced (for a quick rollback) and the newest other one;
# each release carries its own node_modules, so old ones fill the SD card.
KEEP_RELEASES=3
kept=0
while IFS= read -r dir; do
  if [[ "$dir" == "$RELEASE" || "$dir" == "$OLD_LINK" ]]; then
    kept=$((kept + 1))
  fi
done < <(find "$ROOT/app/releases" -mindepth 1 -maxdepth 1 -type d -name '[0-9a-f]*')
while IFS= read -r dir; do
  [[ "$dir" == "$RELEASE" || "$dir" == "$OLD_LINK" ]] && continue
  if ((kept < KEEP_RELEASES)); then
    kept=$((kept + 1))
  else
    runuser -u "$USER_NAME" -- rm -rf -- "$dir"
  fi
done < <(find "$ROOT/app/releases" -mindepth 1 -maxdepth 1 -type d -name '[0-9a-f]*' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
# The service now runs on this Node.js; a failed installation above kept the old one for its rollback.
find "$ROOT/runtime" -mindepth 1 -maxdepth 1 -type d -name 'node-v*' ! -name "$NODE_NAME" -exec runuser -u "$USER_NAME" -- rm -rf -- {} +
printf 'Installed %s for %s at %s (%s:%s)\n' "$REVISION" "$USER_NAME" "$ROOT" "$LISTEN" "$PORT"
