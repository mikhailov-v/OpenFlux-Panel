#!/usr/bin/env python3
"""Verify the clone installer refuses corrupt/mixed releases before sudo/install."""
import hashlib
import io
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

FILES = ['release/openflux-panel.tar.gz', 'release/BUILD.json', 'installer/install-release.sh',
         'installer/install.sh', 'installer/node-launcher', 'installer/panel-ctl', 'installer/l3-ctl',
         'installer/root-helper', 'installer/max-browser', 'installer/engine-builder']

class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root/'installer').mkdir()
        (self.root/'release').mkdir()
        shutil.copy2('installer/install-release.sh', self.root/FILES[2])
        for path in FILES[3:]:
            (self.root/path).write_text('#!/bin/sh\nexit 99\n')
        build = b'{"format":1,"revision":"' + b'a'*40 + b'","node_major":26}'
        (self.root/'release/BUILD.json').write_bytes(build)
        with tarfile.open(self.root/FILES[0], 'w:gz') as archive:
            entry = tarfile.TarInfo('BUILD.json')
            entry.size = len(build)
            archive.addfile(entry, io.BytesIO(build))
        self.sums()

    def sums(self):
        (self.root/'release/SHA256SUMS').write_text(''.join(
            hashlib.sha256((self.root/path).read_bytes()).hexdigest() + '  ' + path + '\n' for path in FILES))

    def check(self, success=False, args=None):
        result = subprocess.run([self.root/FILES[2], *(args or ['--check'])], capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        self.assertNotEqual(result.returncode, 99, 'Must never invoke installer during --check')

    def test_browser_dependencies(self):
        source = Path('installer/install.sh').read_text()
        start = source.index('install_dependencies() {')
        block = source[start:source.index('\nNODE_NAME=', start)]
        mocks = """
set -euo pipefail
dpkg-query() {
    case " $MISSING " in
        *" $3 "*) return 1 ;;
        *) echo "install ok installed" ;;
    esac
}
apt-cache() { echo "  Candidate: $CANDIDATE"; }
apt-get() { echo "$DEBIAN_FRONTEND $*"; }
"""
        update = 'noninteractive update -qq'
        install = 'noninteractive install -y --no-install-recommends '
        for missing, candidate, expected in [
            ('chromium xvfb fonts-liberation', '156.0', [update, install + 'chromium xvfb fonts-liberation']),
            ('curl xvfb', '156.0', [update, install + 'curl xvfb']),
            ('', '156.0', []),
            ('curl chromium xvfb', '(none)', [update, install + 'curl']),
        ]:
            with self.subTest(missing=missing, candidate=candidate):
                result = subprocess.run(['bash', '-c', mocks + block], text=True, capture_output=True,
                                        env={'MISSING': missing, 'CANDIDATE': candidate}, check=True)
                self.assertEqual(result.stdout.splitlines(), expected)
                self.assertEqual('MAX' in result.stderr, candidate == '(none)')

    def test_intact_without_node_or_root(self):
        self.check(True)

    def standalone(self):
        (self.root/'tools').mkdir()
        for name in ('make-installer.sh', 'quick-install.sh'):
            shutil.copy2(Path('tools')/name, self.root/'tools'/name)
        subprocess.run(['bash', 'tools/make-installer.sh'], cwd=self.root, check=True, capture_output=True)
        return (self.root/'artifacts/install.sh').read_bytes()

    def test_standalone_stream(self):
        script = self.standalone()
        with tempfile.TemporaryDirectory() as isolated:
            subprocess.run(['bash', '-s', '--', '--check'], input=script, cwd=isolated,
                           capture_output=True, check=True)

    def test_standalone_corruption(self):
        script = bytearray(self.standalone())
        start = script.index(b"<'OPENFLUX_ARCHIVE'\n") + len(b"<'OPENFLUX_ARCHIVE'\n")
        script[start] = ord('B') if script[start] == ord('A') else ord('A')
        result = subprocess.run(['bash', '-s', '--', '--check'], input=script, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Файл повреждён', result.stderr.decode())

    def test_standalone_rejects_mixed_release(self):
        (self.root/'installer/root-helper').write_text('different version')
        with self.assertRaises(subprocess.CalledProcessError):
            self.standalone()

    def test_corrupt_archive(self):
        with (self.root/FILES[0]).open('ab') as output:
            output.write(b'broken')
        self.check()

    def test_mixed_installer(self):
        (self.root/'installer/node-launcher').write_text('different version')
        self.check()

    def test_incomplete_manifest(self):
        path = self.root/'release/SHA256SUMS'
        path.write_text(path.read_text().splitlines()[0] + '\n')
        self.check()

    def test_missing_release(self):
        (self.root/'release/SHA256SUMS').unlink()
        self.check()

    def test_wrong_manifest_path(self):
        path = self.root/'release/SHA256SUMS'
        path.write_text(path.read_text().replace('installer/node-launcher', '/etc/passwd'))
        self.check()

    def test_mismatched_build_manifest_even_with_valid_sums(self):
        (self.root/'release/BUILD.json').write_text('{}')
        self.sums()
        self.check()

    def test_symlink(self):
        path = self.root/'installer/node-launcher'
        path.unlink()
        path.symlink_to('panel-ctl')
        self.check()

    def test_invalid_archive_with_matching_checksum(self):
        (self.root/FILES[0]).write_bytes(b'not an archive')
        (self.root/'release/BUILD.json').write_bytes(b'')
        self.sums()
        self.check()

    def test_no_bundle_override(self):
        self.check(args=['--check', '--bundle', '/tmp/other'])

    def test_no_install_options_with_check(self):
        self.check(args=['--check', '--port', '8080'])

if __name__ == '__main__':
    unittest.main()
