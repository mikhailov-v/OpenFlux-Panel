#!/bin/bash
# Build a single Bash file from a verified release. Include only the fixed manifest.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
bash installer/install-release.sh --check >/dev/null
mkdir -p artifacts
work=$(mktemp -d artifacts/.installer.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
cut -c67- release/SHA256SUMS > "$work/files"
tar --owner=0 --group=0 --numeric-owner --mtime=@0 -cf "$work/files.tar" release/SHA256SUMS -T "$work/files"
hash=$(sha256sum "$work/files.tar" | cut -d' ' -f1)
{
  cat tools/quick-install.sh
  echo
  echo "main $hash \"\$@\" <<'OPENFLUX_ARCHIVE'"
  base64 "$work/files.tar"
  echo OPENFLUX_ARCHIVE
} > "$work/install.sh"
chmod 755 "$work/install.sh"
mv -f "$work/install.sh" artifacts/install.sh
echo 'Собран artifacts/install.sh'
