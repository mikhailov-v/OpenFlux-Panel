#!/bin/bash
# Install the prebuilt release placed next to this installer (release/, see tools/deploy.sh).
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
REPO=$(cd -- "$(dirname -- "$0")/.." && pwd)
usage() {
  echo 'Usage: sudo installer/install-release.sh [--root /var/lib/openflux-panel] [--port 18084] [--listen IPv4 --origin http://HOST:PORT]'
  echo '       installer/install-release.sh --check'
}
ARGS=() CHECK=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK=true; shift;;
    --help) usage; exit 0;;
    --user|--root|--port|--listen|--origin)
      [[ $# -ge 2 ]] || { usage >&2; exit 2; }
      ARGS+=("$1" "$2"); shift 2;;
    *) usage >&2; exit 2;;
  esac
done
[[ "$CHECK" != true || ${#ARGS[@]} == 0 ]] || { usage >&2; exit 2; }
cd "$REPO"
# Require the complete fixed manifest, not an arbitrary list of paths supplied
# by an archive. These sums detect corruption/mixed versions, not authenticity.
FILES=(release/openflux-panel.tar.gz release/BUILD.json installer/install-release.sh installer/install.sh installer/node-launcher installer/panel-ctl installer/l3-ctl installer/root-helper installer/max-browser installer/engine-builder installer/panel-update installer/panel-uninstall installer/panel-restore installer/units/openflux-panel.service installer/units/openflux-node@.service installer/units/openflux-panel-l3.service installer/units/openflux-panel-l3.timer installer/units/openflux-panel-helper.socket installer/units/openflux-panel-helper@.service installer/units/openflux-max-browser.socket installer/units/openflux-max-browser@.service installer/units/openflux-engine-builder.socket installer/units/openflux-engine-builder@.service)
[[ -f release/SHA256SUMS ]] || { echo 'No prepared release in this checkout; see docs/install.md' >&2; exit 2; }
mapfile -t SUMS < release/SHA256SUMS
[[ ${#SUMS[@]} == ${#FILES[@]} ]] || { echo 'Incomplete release manifest' >&2; exit 2; }
for i in "${!FILES[@]}"; do
  [[ ${SUMS[$i]} =~ ^[a-f0-9]{64}\ \ ${FILES[$i]//./\.}$ && -f ${FILES[$i]} && ! -L ${FILES[$i]} ]] || { echo 'Invalid release manifest or file' >&2; exit 2; }
done
sha256sum --check --strict release/SHA256SUMS
tar -xOzf release/openflux-panel.tar.gz BUILD.json | cmp -s release/BUILD.json - || { echo 'Build manifest mismatch' >&2; exit 2; }
if [[ "$CHECK" == true ]]; then
  echo 'Release archive and installer match. No system changes made.'
  exit 0
fi
[[ $EUID == 0 ]] || { echo 'Run with sudo, or use --check to verify only' >&2; exit 2; }
exec "$REPO/installer/install.sh" \
  --bundle "$REPO/release/openflux-panel.tar.gz" --sha256 "${SUMS[0]:0:64}" "${ARGS[@]}"
