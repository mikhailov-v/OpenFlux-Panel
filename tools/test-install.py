#!/usr/bin/env python3
"""Install, update and remove the panel in a disposable container with systemd.

    tools/test-install.py [--previous install.sh] IMAGE     for example debian:trixie

Needs Docker and artifacts/install.sh (npm run release:prepare, then tools/make-installer.sh).
The update starts from the latest published release, or from --previous. The container is
privileged, because systemd runs in it; nothing is installed on this computer.
A stub replaces the OpenFlux engine, and Chromium is left out: neither tunnels nor browser
sign-in are checked here.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys
import tempfile
import time
import urllib.request

RELEASE = 'https://github.com/mikhailov-v/OpenFlux-Panel/releases/latest/download/'
ROOT = '/var/lib/openflux-panel'
PASSWORD = 'install-test-password'
NODE = 'a' * 32
UNIT = f'openflux-node@{NODE}.service'
DOCKERFILE = """FROM {image}
# Debian would add 300 MB of Chromium; the installer goes on without it, as on Ubuntu.
RUN printf 'Package: chromium\\nPin: release *\\nPin-Priority: -1\\n' > /etc/apt/preferences.d/no-chromium \\
 && apt-get update -qq && apt-get install -y -qq --no-install-recommends systemd dbus >/dev/null
"""
# What the panel would write for a node; the engine only has to keep running.
STUB_NODE = f"""
engine={ROOT}/runtime/engines/test/stub node={ROOT}/data/nodes/{NODE} revision=revisions/{'b' * 32}
runuser -u openflux -- mkdir -p "$engine" "$node/$revision"
printf '#!/bin/bash\\nexec sleep infinity\\n' > "$engine/openflux"
chmod 755 "$engine/openflux"
echo 'Mode = l4' > "$node/$revision/node.conf"
echo key > "$node/$revision/channel.key"
ln -s "$revision" "$node/current"
ln -s "$engine/openflux" "$node/engine"
chown -hR openflux:openflux {ROOT}/runtime/engines {ROOT}/data/nodes
openflux-panel-ctl start {NODE}
"""


class Failure(Exception):
    pass


def check(condition, message):
    if not condition: raise Failure(message)


class Machine:
    """The container; every command runs in it as root."""

    def __init__(self):
        self.name = f'openflux-install-test-{os.getpid()}'

    def start(self, image, installers):
        subprocess.run(['docker', 'build', '-q', '-t', self.name, '-'], input=DOCKERFILE.format(image=image),
                       text=True, check=True, stdout=subprocess.DEVNULL)
        mounts = [arg for name, path in installers.items() for arg in ('-v', f'{path.resolve()}:/{name}.sh:ro')]
        subprocess.run(['docker', 'run', '-d', '--name', self.name, '--privileged', '--cgroupns=private',
                        '--tmpfs', '/run', '--tmpfs', '/tmp:exec', *mounts, self.name,
                        '/usr/lib/systemd/systemd'], check=True, stdout=subprocess.DEVNULL)
        for _ in range(60):
            if self.run('systemctl is-system-running || true').strip() in ('running', 'degraded'): return
            time.sleep(0.5)
        raise Failure('systemd did not start')

    def close(self):
        for command in (['rm', '-f', '-v'], ['rmi', '-f']):
            subprocess.run(['docker', *command, self.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def run(self, script):
        result = subprocess.run(['docker', 'exec', self.name, 'bash', '-euo', 'pipefail', '-c', script],
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=600)
        check(result.returncode == 0, f'exit {result.returncode}: {script.strip()}\n{result.stdout}')
        return result.stdout

    def answer(self, command, answers, timeout=600):
        """Run a command on a terminal and type an answer at each prompt."""
        pid, terminal = pty.fork()
        if pid == 0: os.execvp('docker', ['docker', 'exec', '-it', self.name, 'bash', '-c', command])
        output, seen, deadline = b'', 0, time.monotonic() + timeout
        try:
            while True:
                check(time.monotonic() < deadline, 'No end of the installation:\n' + output.decode(errors='replace'))
                if not select.select([terminal], [], [], 1)[0]: continue
                try: chunk = os.read(terminal, 65536)
                except OSError: break  # The terminal is closed: the command ended.
                if not chunk: break
                output += chunk
                for prompt, reply in answers.items():
                    at = output.find(prompt.encode(), seen)
                    if at >= 0:
                        seen = at + len(prompt.encode())
                        os.write(terminal, reply.encode() + b'\n')
        finally:
            os.close(terminal)
            status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        text = output.decode(errors='replace')
        check(status == 0, f'exit {status}: {command}\n{text}')
        return text

    def api(self, method, path, body=None):
        """A request of the signed-in browser; sign-in stores its cookie and CSRF token."""
        origin = 'http://127.0.0.1:18084'
        args = ['docker', 'exec', '-i', self.name, 'curl', '-sS', '--fail-with-body', '--max-time', '20',
                '-b', '/tmp/cookies', '-c', '/tmp/cookies', '-X', method, '-H', 'X-Panel: 1', '-H', 'Origin: ' + origin]
        if path != '/api/login': args += ['-H', 'X-CSRF-Token: ' + self.csrf]
        if body is not None: args += ['-H', 'Content-Type: application/json', '--data-binary', '@-']
        result = subprocess.run([*args, origin + path], input=json.dumps(body), text=True, capture_output=True)
        check(result.returncode == 0, f'{method} {path}: {result.stdout}{result.stderr}')
        return json.loads(result.stdout)

    def sign_in(self):
        self.csrf = self.api('POST', '/api/login', {'password': PASSWORD})['csrf']

    def main_pid(self):
        return self.run(f'systemctl show {UNIT} -p MainPID --value').strip()


def install(machine, name):
    machine.answer(f'bash /{name}.sh', {'Номер [0]: ': '', 'Пароль панели (от 8 символов): ': PASSWORD,
                                        'Повторите пароль: ': PASSWORD})
    machine.run('systemctl is-active openflux-panel.service')
    machine.sign_in()
    machine.api('POST', '/api/accounts', {'provider': 'max', 'name': 'Install test'})
    if name == 'new':
        machine.run(f'tar -czf /root/flat.tgz -C {ROOT}/data .; tar -czf /root/old.tgz -C {ROOT} data')
    machine.run(STUB_NODE)
    machine.run(f'sleep 1; systemctl is-active {UNIT}')


def check_running(machine):
    """What a new version must provide after an installation and after an update."""
    machine.run('systemctl is-active openflux-panel.service openflux-panel-helper.socket '
                'openflux-max-browser.socket openflux-engine-builder.socket')
    machine.sign_in()
    names = json.dumps(machine.api('GET', '/api/accounts'), ensure_ascii=False)
    check('Install test' in names, 'The account is missing: ' + names)
    status = json.loads(machine.run('openflux-panel-l3 prepare >/dev/null 2>&1; openflux-panel-l3 status'))
    check(status['rule'] and status['persistent'], f'L3 is not ready: {status}')
    machine.run(f'openflux-panel-ctl restart {NODE}; systemctl is-active {UNIT}')
    limit = machine.run(f'cat "/sys/fs/cgroup$(systemctl show {UNIT} -p ControlGroup --value)/memory.max"').strip()
    check(limit.isdecimal(), f'The node has no memory limit: {limit}')


def restore(machine):
    enabled_only = 'openflux-node@' + 'b'*32 + '.service'
    machine.run(f'systemctl enable {enabled_only}')
    pid = machine.main_pid()
    machine.run('openflux-panel-restore --check /root/flat.tgz; openflux-panel-restore --check /root/old.tgz')
    machine.run('head -c 100 /root/old.tgz >/root/bad.tgz; ! openflux-panel-restore /root/bad.tgz')
    check(machine.main_pid() == pid, 'Validation disturbed a running service')
    # Force just the replacement to fail startup. The old tree must still start and
    # regain its original node, including an independently enabled unit.
    machine.run(f'''touch {ROOT}/data/original
        mkdir -p /etc/systemd/system/openflux-panel.service.d
        printf '[Service]\nExecStartPre=/usr/bin/test -f {ROOT}/data/original\nRestart=no\n' > /etc/systemd/system/openflux-panel.service.d/test.conf
        systemctl daemon-reload
        if openflux-panel-restore /root/flat.tgz; then exit 1; fi
        test -f {ROOT}/data/original
        systemctl is-active {UNIT}
        systemctl is-enabled {UNIT}
        systemctl is-enabled {enabled_only}
        test "$(systemctl is-active {enabled_only})" = inactive
        rm /etc/systemd/system/openflux-panel.service.d/test.conf
        rmdir /etc/systemd/system/openflux-panel.service.d
        systemctl daemon-reload''')
    machine.sign_in()
    machine.run('openflux-panel-restore /root/old.tgz')
    machine.sign_in()
    machine.run(f'test ! -e {ROOT}/data/data; test ! -e {ROOT}/data/nodes/{NODE}; '
                f'test "$(systemctl is-active {UNIT})" = inactive; test "$(systemctl is-enabled {UNIT})" = disabled')
    machine.run(f'test "$(systemctl is-enabled {enabled_only})" = disabled')
    machine.run('openflux-panel-restore /root/flat.tgz')
    machine.sign_in()
    machine.run(STUB_NODE)


def remove(machine, options, backups):
    machine.run('rm -f /root/openflux-*; openflux-panel-uninstall --yes ' + options)
    archives = machine.run("find /root -name 'openflux-panel-backup-*.tar.gz'").split()
    check(len(archives) == backups, f'Expected {backups} backups: {archives}')
    for archive in archives:
        content = machine.run(f'tar -tzf {archive}').splitlines()
        for name in ('./panel.sqlite3', './password.json', f'./nodes/{NODE}/current'):
            check(name in content, f'{name} is not in the backup: {content}')
    left = machine.run("""
        find / -xdev -path /root -prune -o -name '*openflux*' -print
        find /run -name '*openflux*'
        getent passwd openflux || true
        getent group openflux || true
        iptables -S | grep openflux || true
        systemctl list-unit-files --no-legend '*openflux*' || true
    """).strip()
    check(not left, 'Left after the removal:\n' + left)


def test_update(machine, version):
    install(machine, 'previous')
    pid = machine.main_pid()
    # As the button in the panel does it: a systemd unit without a terminal.
    output = machine.run(f'systemd-run --quiet --collect --wait --pipe bash /new.sh --update {version}')
    if 'уже установлена' in output:
        print('  this commit is the published release: nothing to update')
        return
    check(machine.main_pid() == pid, 'The update restarted a running node')
    archives = machine.run("find /root -name 'openflux-data-*.tgz'").split()
    check(archives, 'The update made no backup')
    check('./panel.sqlite3' in machine.run(f'tar -tzf {archives[0]}').splitlines(), 'Update backup is nested')
    check_running(machine)


def download(directory):
    path = Path(directory)/'previous.sh'
    for name, target in (('install.sh.sha256', None), ('install.sh', path)):
        with urllib.request.urlopen(RELEASE + name, timeout=60) as response: data = response.read()
        if target is None: digest = data.decode().strip()
        else: target.write_bytes(data)
    check(hashlib.sha256(path.read_bytes()).hexdigest() == digest, 'The published installer is corrupt')
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('image')
    parser.add_argument('--previous', type=Path)
    options = parser.parse_args()
    if not re.fullmatch(r'[a-z0-9./-]+:[A-Za-z0-9._-]+', options.image): parser.error('IMAGE must be NAME:TAG')
    os.chdir(Path(__file__).resolve().parent.parent)
    new = Path('artifacts/install.sh')
    if not new.is_file(): parser.error(f'{new} is missing: npm run release:prepare && tools/make-installer.sh')
    version = json.loads(Path('package.json').read_text())['version']
    with tempfile.TemporaryDirectory() as directory:
        machine = Machine()
        try:
            previous = options.previous or download(directory)
            machine.start(options.image, {'new': new, 'previous': previous})
            for name, step in [
                ('install', lambda: (install(machine, 'new'), check_running(machine))),
                ('restore both formats and retire old units', lambda: restore(machine)),
                ('remove, keeping a backup', lambda: remove(machine, '', 1)),
                ('update from the previous release', lambda: test_update(machine, version)),
                ('remove without a backup', lambda: remove(machine, '--no-backup', 0)),
            ]:
                started = time.monotonic()
                print(f'{options.image}: {name}', flush=True)
                step()
                print(f'  ok, {time.monotonic() - started:.0f} s', flush=True)
        except Failure as error:
            print(f'FAILED: {error}', file=sys.stderr)
            try: print(machine.run("journalctl --no-pager -n 60 -u 'openflux-*'"), file=sys.stderr)
            except Failure: pass
            return 1
        finally:
            machine.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
