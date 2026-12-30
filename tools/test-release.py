#!/usr/bin/env python3
"""Verify the clone installer refuses corrupt/mixed releases before sudo/install."""
import hashlib
import io
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tarfile
import tempfile
import unittest

FILES = ['release/openflux-panel.tar.gz', 'release/BUILD.json', 'installer/install-release.sh',
         'installer/install.sh', 'installer/node-launcher', 'installer/panel-ctl', 'installer/l3-ctl',
         'installer/root-helper', 'installer/max-browser', 'installer/engine-builder', 'installer/panel-update',
         'installer/panel-uninstall', 'installer/panel-restore',
         'installer/units/openflux-panel.service',
         'installer/units/openflux-node@.service',
         'installer/units/openflux-panel-l3.service',
         'installer/units/openflux-panel-l3.timer',
         'installer/units/openflux-panel-helper.socket',
         'installer/units/openflux-panel-helper@.service',
         'installer/units/openflux-max-browser.socket',
         'installer/units/openflux-max-browser@.service',
         'installer/units/openflux-engine-builder.socket',
         'installer/units/openflux-engine-builder@.service']

class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root/'installer/units').mkdir(parents=True)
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

    def test_update_worker(self):
        # Exercise the actual worker with a local release and no system writes.
        worker = Path('installer/panel-update').read_text().replace('@VERSION@', '0.1.5')
        state = self.root/'update-state'
        worker = worker.replace('/run/openflux-panel-update', str(state))
        fake = self.root/'install.sh'
        fake.write_text('test "$1" = --update && test "$2" = 0.1.6 || exit 1\ntouch "$FIXTURE/installed"\n')
        checksum = self.root/'install.sh.sha256'
        checksum.write_text(hashlib.sha256(fake.read_bytes()).hexdigest())
        mock = 'curl() { cp "$FIXTURE/$(basename "${!#}")" .; }\n'
        def run(version):
            return subprocess.run(['bash', '-c', mock + worker, 'worker', version],
                                  env={'FIXTURE': str(self.root)}, capture_output=True)
        self.assertNotEqual(run('0.1.5').returncode, 0)
        self.assertNotEqual(run('0.1.4').returncode, 0)
        self.assertNotEqual(run('../../test').returncode, 0)
        self.assertFalse((self.root/'installed').exists())
        self.assertEqual(run('0.1.6').returncode, 0)
        self.assertEqual(state.read_text(), '0.1.6 done\n')
        (self.root/'installed').unlink()
        checksum.write_text('0'*64)
        self.assertNotEqual(run('0.1.6').returncode, 0)
        self.assertEqual(state.read_text(), '0.1.6 failed\n')
        self.assertFalse((self.root/'installed').exists())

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
            ('libatomic1', '156.0', [update, install + 'libatomic1']),
            ('', '156.0', []),
            ('curl chromium xvfb', '(none)', [update, install + 'curl']),
        ]:
            with self.subTest(missing=missing, candidate=candidate):
                result = subprocess.run(['bash', '-c', mocks + block], text=True, capture_output=True,
                                        env={'MISSING': missing, 'CANDIDATE': candidate}, check=True)
                self.assertEqual(result.stdout.splitlines(), expected)
                self.assertEqual('MAX' in result.stderr, candidate == '(none)')

    def test_uninstall_removes_every_installed_file(self):
        installer = Path('installer/install.sh').read_text()
        uninstaller = Path('installer/panel-uninstall').read_text()
        def files(source, start):
            block = source[source.index(start):]
            block = block[:block.index(')')+1]
            names = '\n'.join(re.findall(r'^(?:[A-Z]+_SOCKET|CONFIG|UNITS)=.*$', source, re.M))
            return subprocess.run(['bash', '-c', names + '\n' + block + '\nprintf "%s\\n" "${FILES[@]}" | sort'],
                                  text=True, capture_output=True, check=True).stdout.splitlines()
        self.assertEqual(files(uninstaller, 'FILES=('), files(installer, 'FILES=('))
        # Every file installed outside the installation directory is in the list the rollback uses.
        for path in re.findall(r'^install -o root .* "?(/\S+?)"?$', installer, re.M):
            if '$' not in path: self.assertIn(path, files(installer, 'FILES=('))

    def test_release_contains_every_installer_file(self):
        self.assertEqual(sorted(str(path) for path in Path('installer').rglob('*') if path.is_file()),
                         sorted(path for path in FILES if path.startswith('installer/')))
        listed = re.search(r'^const files = \[\n(.*?)^\];', Path('tools/prepare-release.mjs').read_text(), re.M | re.S)
        self.assertEqual(re.findall(r"'(.+)'", listed[1]), FILES)

    def test_backup_creation_never_reuses_a_previous_name(self):
        source = Path('installer/panel-uninstall').read_text()
        block = source[source.index('  if [[ "$backup" == true && -d'):source.index('  for unit in openflux-panel.service')]
        block = block.replace('/root/', '"$root"/')
        (self.root/'data').mkdir()
        old = self.root/'openflux-panel-backup-20260101-000000.tar.gz'
        old.write_bytes(b'previous')
        script = """
set -eu
root=$1 backup=true USER_NAME=openflux
date() { echo 20260101-000000; }
runuser() { printf saved; return "$RESULT"; }
systemctl() { true; }
fail() { exit 1; }
""" + block
        for result in (0, 0, 1):
            proc = subprocess.run(['bash','-c',script,'test',str(self.root)], env={'RESULT':str(result)}, capture_output=True)
            self.assertEqual(proc.returncode, result, proc.stderr)
            self.assertEqual(old.read_bytes(), b'previous')
        self.assertEqual(len(list(self.root.glob('openflux*.tar.gz'))), 3)

    def test_restore_refuses_ambiguous_layout_and_unsafe_members(self):
        import runpy
        restore = runpy.run_path('installer/panel-restore')
        for path, target in [('data/panel.sqlite3', ''), ('../outside', ''), ('accounts/escape','/tmp')]:
            data = io.BytesIO()
            with tarfile.open(fileobj=data, mode='w:gz') as archive:
                for name in ('panel.sqlite3', 'password.json', path):
                    member = tarfile.TarInfo(name)
                    if name == path and target:
                        member.type = tarfile.SYMTYPE
                        member.linkname = target
                    archive.addfile(member)
            with tempfile.TemporaryDirectory() as stage:
                with self.assertRaises(ValueError):
                    restore['extract'](io.BytesIO(data.getvalue()),Path(stage))

    def test_uninstall_refuses_unknown_options(self):
        for args in (['--force'], ['--yes', '/']):
            self.assertEqual(subprocess.run(['bash', 'installer/panel-uninstall', *args],
                                            capture_output=True).returncode, 2)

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

    def test_address_selection(self):
        script = """
source tools/quick-install.sh
hostname() { echo 192.168.1.2; }
check_port() { echo "Checking $1:$2"; }
choose_address
echo "$origin"
"""
        for answers, expected in [
            ('\n', 'http://127.0.0.1:18084'),
            ('1\n\n', 'http://192.168.1.2:8080'),
            ('1\n9090\n', 'http://192.168.1.2:9090'),
            ('1\n1024\n', 'http://192.168.1.2:1024'),
            ('1\n65535\n', 'http://192.168.1.2:65535'),
        ]:
            with self.subTest(answers=answers):
                output = subprocess.run(['bash', '-c', script], input=answers, text=True,
                                        capture_output=True, check=True).stdout
                self.assertEqual(output.splitlines()[-1], expected)
                if answers.startswith('1'):
                    self.assertIn('Checking ' + expected.removeprefix('http://'), output)
                else:
                    self.assertNotIn('Checking', output)

    def test_port_retries_invalid_and_busy(self):
        with socket.socket() as busy, socket.socket() as free:
            busy.bind(('127.0.0.1', 0))
            busy.listen()
            free.bind(('127.0.0.1', 0))
            port = free.getsockname()[1]
            free.close()
            answers = f'abc\n1023\n65536\n08080\n{busy.getsockname()[1]}\n{port}\n'
            script = 'source tools/quick-install.sh; host=127.0.0.1; choose_port; echo "$port"'
            output = subprocess.run(['bash', '-c', script], input=answers, text=True,
                                    capture_output=True, check=True).stdout
            self.assertEqual(output.count('от 1024 до 65535'), 4)
            self.assertIn('уже занят', output)
            self.assertEqual(output.splitlines()[-1], str(port))

    def test_unattended_update_keeps_address_and_checks_version(self):
        manifest = b'{\n  "version": "0.1.6",\n  "private": true\n}\n'
        with tarfile.open(self.root/FILES[0], 'w:gz') as archive:
            for name, data in [('package.json', manifest), ('BUILD.json', (self.root/FILES[1]).read_bytes())]:
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
        # Only the disposable fake installer runs. Capture the options it would receive.
        install = self.root/'installer/install.sh'
        install.write_text('#!/bin/bash\necho "$OPENFLUX_BACKUP $*" > "$FIXTURE/call"\n')
        install.chmod(0o755)
        wrapper = self.root/'installer/install-release.sh'
        wrapper.write_text(wrapper.read_text().replace('$EUID == 0', '1 == 1'))
        self.sums()
        script = self.standalone().decode().replace('EUID == 0', '1 == 1').replace('/etc/', str(self.root)+'/etc/')
        (self.root/'etc/systemd/system').mkdir(parents=True)
        (self.root/'etc/openflux-panel.conf').write_text('/var/lib/openflux-panel\nopenflux\n')
        (self.root/'etc/systemd/system/openflux-panel.service').write_text(
            'Environment=PANEL_HOST=192.168.1.2\nEnvironment=PANEL_PORT=9090\n'
            'Environment=PANEL_ORIGIN=http://192.168.1.2:9090\n')
        def run(version):
            return subprocess.run(['bash','-s','--','--update',version], input=script, text=True,
                                  env={'FIXTURE':str(self.root)}, capture_output=True)
        self.assertNotEqual(run('0.1.7').returncode, 0)
        self.assertFalse((self.root/'call').exists())
        result = run('0.1.6')
        self.assertEqual(result.returncode, 0, result.stderr)
        call = (self.root/'call').read_text()
        self.assertTrue(call.startswith('yes --bundle '))
        self.assertTrue(call.endswith('--listen 192.168.1.2 --port 9090 --origin http://192.168.1.2:9090\n'))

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
