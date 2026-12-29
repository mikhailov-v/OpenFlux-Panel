#!/bin/bash
# Run after npm run release:prepare in a clean checkout of the release tag.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
grep -qF "\"revision\":\"$(git rev-parse HEAD)\"" release/BUILD.json
tools/make-installer.sh
bash artifacts/install.sh --check
sha256sum artifacts/install.sh | cut -d' ' -f1 > artifacts/install.sh.sha256
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a stable version');
const entry = readFileSync('CHANGELOG.md', 'utf8').split(/^## /m)[1];
if (!entry?.startsWith(version + '\n')) throw Error('Missing changelog for ' + version);
const notes = entry.slice(version.length).trim();
if (!notes || notes.length > 4000) throw Error('Invalid release notes');
writeFileSync('artifacts/latest.json', JSON.stringify({ version, date: new Date().toISOString().slice(0,10), notes }) + '\n');
writeFileSync('artifacts/notes.md', notes + '\n');
JS
