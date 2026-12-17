#!/bin/bash
# Fetch a complete release before requesting privileges. Also works as bash <(wget ...).
set -euo pipefail
main() {
  local url=https://github.com/mikhailov-v/OpenFlux-admin-panel/releases/latest/download digest
  work=$(mktemp -d /tmp/openflux-download.XXXXXXXX)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  wget --https-only -nv -T 60 -t 3 -O install.sh.sha256 "$url/install.sh.sha256"
  wget --https-only -nv -T 60 -t 3 -O install.sh "$url/install.sh"
  digest=$(cat install.sh.sha256)
  [[ $digest =~ ^[0-9a-f]{64}$ ]] && echo "$digest  install.sh" | sha256sum --status -c - || {
    echo 'Контрольная сумма установщика не совпадает. Повторите загрузку.' >&2
    exit 1
  }
  if [[ ${1:-} == --check || $EUID == 0 ]]; then
    bash install.sh "$@"
  else
    sudo bash install.sh "$@"
  fi
}
main "$@"
