import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseOwn } from '../core/json.js';
const run = promisify(execFile);
test('privileged L3 helper preserves foreign rules, handles route changes, repeats safely and refuses arbitrary arguments', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'l3-helper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'bin'));
  const state = join(root, 'state.json'),
    helper = join(root, 'helper');
  // Test copy only: sandbox all commands and /run files; production has a fixed PATH.
  writeFileSync(
    helper,
    readFileSync('installer/l3-ctl', 'utf8')
      .replace('export PATH=/usr/sbin:/usr/bin:/sbin:/bin', `export PATH=${root}/bin:/usr/bin:/bin`)
      .replaceAll('/run/openflux-panel-l3', root + '/run'),
    { mode: 0o700 },
  );
  const stub = `#!/usr/bin/python3
import json,sys,os
p=${JSON.stringify(state)}
s=json.load(open(p)); cmd=os.path.basename(sys.argv[0]); args=sys.argv[1:]; code=0
if cmd=='ip':
 if s.get('offline'): sys.exit(1)
 print('8.8.8.8 via 192.168.0.1 dev eth0 src '+s['ip'])
elif cmd=='systemctl':
 if args[0]=='show': print('cap_net_raw')
 elif args[0]=='enable': s['enabled']=True
 elif args[0]=='start': s['active']=True
 elif args[0]=='is-enabled': code=0 if s.get('enabled') else 1
 elif args[0]=='is-active': code=0 if s.get('active') else 1
 elif args[0]=='restart':
  import subprocess
  code=subprocess.call(['bash',${JSON.stringify(helper)},'apply']); s=json.load(open(p))
elif cmd=='iptables':
 args=args[2:]; action=args[0]; rule=args[1:]
 if action=='-S':
  for r in s['rules']: print('-A '+' '.join(r))
 elif action=='-C': code=0 if rule in s['rules'] else 1
 elif action=='-I': s['rules'].insert(0,rule)
 elif action=='-D': s['rules'].remove(rule)
 else: sys.exit(9)
json.dump(s,open(p,'w'));sys.exit(code)
`;
  for (const cmd of ['ip', 'systemctl', 'iptables']) writeFileSync(join(root, 'bin', cmd), stub, { mode: 0o700 });
  const foreign = ['OUTPUT', '-s', '192.168.0.7/32', '-p', 'tcp', '--tcp-flags', 'RST', 'RST', '-j', 'DROP'];
  writeFileSync(state, JSON.stringify({ ip: '192.168.0.7', rules: [foreign] }));
  const invoke = (...args: string[]) => run('bash', [helper, ...args]);
  assert.equal(parseOwn<{ rule: boolean }>((await invoke('status')).stdout).rule, false);
  assert.equal(parseOwn<{ persistent: boolean }>((await invoke('prepare')).stdout).persistent, true);
  await invoke('apply');
  // State of the iptables/ip stubs above.
  type StubState = { ip: string; rules: string[][]; offline?: boolean };
  let data = parseOwn<StubState>(readFileSync(state, 'utf8'));
  assert.equal(data.rules.length, 2);
  assert.deepEqual(data.rules[1], foreign);
  data.ip = '192.168.0.8';
  writeFileSync(state, JSON.stringify(data));
  await invoke('apply');
  data = parseOwn<StubState>(readFileSync(state, 'utf8'));
  assert.equal(data.rules.length, 2);
  assert.deepEqual(data.rules[1], foreign);
  assert.ok(data.rules[0]!.includes('192.168.0.8/32'));
  assert.equal(readFileSync(join(root, 'run/address'), 'utf8').trim(), '192.168.0.8');
  const before = readFileSync(state, 'utf8');
  await assert.rejects(invoke('apply', '1.2.3.4'));
  await assert.rejects(invoke('shell'));
  assert.equal(readFileSync(state, 'utf8'), before);
  data.offline = true;
  writeFileSync(state, JSON.stringify(data));
  await assert.rejects(invoke('apply'));
  assert.deepEqual(parseOwn<StubState>(readFileSync(state, 'utf8')).rules, data.rules);
  // Uninstalling takes every rule of ours, for any address and without a route, and nothing else.
  await invoke('remove');
  assert.deepEqual(parseOwn<StubState>(readFileSync(state, 'utf8')).rules, [foreign]);
  await invoke('remove');
});
