#!/usr/bin/env python3
"""Root operator acceptance: consistent backup + restoration on the SAME host/path.

drill NEW_BACKUP_DIRECTORY: stop writers, snapshot, verify/extract, swap the whole
installation, restart prior services. A failed activation returns to the original
tree only after all replacement writers are confirmed stopped. Both copies remain.
verify BACKUP_DIRECTORY: verify hashes, archive paths and SQLite without activation.
rollback BACKUP_DIRECTORY: return to the retained original after an interrupted drill.
No HTTP endpoint or sudoers permission is installed for this tool.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import sqlite3
import stat
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from urllib.parse import urlsplit
import shlex

CONFIG = Path('/etc/openflux-panel.conf')
SYSTEM_FILES = [str(CONFIG), '/usr/local/sbin/openflux-panel-restore', '/usr/local/sbin/openflux-panel-uninstall', '/usr/local/libexec/openflux-panel-helper',
    '/etc/systemd/system/openflux-panel-helper.socket', '/etc/systemd/system/openflux-panel-helper@.service',
    '/usr/local/libexec/openflux-panel-node', '/usr/local/sbin/openflux-panel-ctl',
    '/usr/local/sbin/openflux-panel-l3', '/etc/systemd/system/openflux-panel.service',
    '/etc/systemd/system/openflux-node@.service', '/etc/systemd/system/openflux-panel-l3.service',
    '/etc/systemd/system/openflux-panel-l3.timer', '/usr/local/libexec/openflux-max-browser',
    '/etc/systemd/system/openflux-max-browser.socket', '/etc/systemd/system/openflux-max-browser@.service',
    '/usr/local/libexec/openflux-panel-update', '/usr/local/libexec/openflux-engine-builder', '/etc/systemd/system/openflux-engine-builder.socket',
    '/etc/systemd/system/openflux-engine-builder@.service']
PANEL = 'openflux-panel.service'

class RecoveryError(Exception): pass

def digest(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def command(args, timeout=90):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if p.returncode:
        raise RecoveryError('Command failed: '+Path(args[0]).name)
    return p.stdout

def atomic_json(path, value):
    # A power loss can leave a temporary file. It must not prevent the next
    # journal update (in particular the operator's interrupted-drill rollback).
    fd, name = tempfile.mkstemp(prefix='.'+path.name+'.', suffix='.partial',dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream, sort_keys=True)
            stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_RDONLY)
    try: os.fsync(fd)
    finally: os.close(fd)

def scan(root):
    result = {}
    def visit(path):
        info = path.lstat()
        row = dict(mode=stat.S_IMODE(info.st_mode), uid=info.st_uid, gid=info.st_gid)
        name = str(path.relative_to(root))
        if stat.S_ISLNK(info.st_mode):
            row.update(kind='link', target=os.readlink(path))
            target = Path(os.path.normpath(path.parent / row['target']))
            if not target.is_relative_to(root):
                raise RecoveryError('Installation contains a link outside its root')
        elif stat.S_ISREG(info.st_mode):
            row.update(kind='file', size=info.st_size, sha256=digest(path))
        elif stat.S_ISDIR(info.st_mode):
            row.update(kind='directory')
        else:
            raise RecoveryError('Installation contains a special file')
        result[name] = row
        if row['kind'] == 'directory':
            for child in sorted(path.iterdir()): visit(child)
    visit(root)
    return result

def check_archive(path, manifest, original_root):
    seen = set()
    with tarfile.open(path, 'r:') as archive:
        for item in archive:
            relative = PurePosixPath(item.name)
            name = str(relative)
            if relative.is_absolute() or '..' in relative.parts or name in seen or name not in manifest:
                raise RecoveryError('Unexpected or unsafe archive path')
            seen.add(name)
            expected = manifest[name]
            kind = 'directory' if item.isdir() else 'file' if item.isfile() else 'link' if item.issym() else 'unsupported'
            if kind != expected['kind'] or item.mode != expected['mode'] or item.uid != expected['uid'] or item.gid != expected['gid']:
                raise RecoveryError('Archive metadata mismatch')
            for parent in relative.parents:
                if str(parent) in manifest and manifest[str(parent)]['kind'] != 'directory':
                    raise RecoveryError('Archive entry traverses a link')
            if kind == 'file' and item.size != expected['size']:
                raise RecoveryError('Archive size mismatch')
            if kind == 'link':
                target = Path(os.path.normpath(Path(original_root) / relative.parent / item.linkname))
                if item.linkname != expected['target'] or not target.is_relative_to(original_root):
                    raise RecoveryError('Unsafe archive link')
    if seen != set(manifest): raise RecoveryError('Incomplete archive')

def database_check(root):
    db = sqlite3.connect((root/'data/panel.sqlite3').as_uri()+'?mode=ro', uri=True)
    try:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]: raise RecoveryError('SQLite integrity check failed')
        if db.execute('PRAGMA foreign_key_check').fetchall(): raise RecoveryError('SQLite foreign keys invalid')
        if db.execute('SELECT count(*) FROM jobs WHERE holds_lock=1').fetchone()[0]:
            raise RecoveryError('Unfinished jobs require review before recovery')
        ids = [r[0] for r in db.execute('SELECT node_id FROM managed_nodes')]
        if any(not re.fullmatch('[a-f0-9]{32}', i) for i in ids): raise RecoveryError('Invalid managed ID')
        return ids
    finally: db.close()

def service(unit):
    values = dict(line.split('=', 1) for line in command(['systemctl','show','--no-pager',unit,
        '-p','ActiveState','-p','UnitFileState','-p','MainPID']).splitlines())
    return dict(active=values['ActiveState'], enabled=values['UnitFileState'], pid=values['MainPID'])

def stop(unit):
    command(['systemctl','stop',unit])
    value = service(unit)
    if value['active'] not in ['inactive','failed'] or value['pid'] != '0':
        raise RecoveryError('Writer stop not confirmed: '+unit)

def resume(states):
    # Start receivers before allowing the panel watchdog to run.
    order = [u for u in states if u != PANEL]+([PANEL] if PANEL in states else [])
    for unit in order:
        saved = states[unit]
        command(['systemctl','enable' if saved['enabled']=='enabled' else 'disable',unit])
        if saved['active']=='active': command(['systemctl','start',unit])
        value = service(unit)
        if value['enabled'] != saved['enabled'] or (value['active']=='active') != (saved['active']=='active'):
            raise RecoveryError('Service restoration failed: '+unit)

def health_check():
    env = dict(item.split('=',1) for item in shlex.split(command(['systemctl','show',PANEL,'-p','Environment','--value'])))
    listen = env.get('PANEL_HOST') or '127.0.0.1'
    if listen == '0.0.0.0': listen = '127.0.0.1'
    address = 'http://'+listen+':'+env['PANEL_PORT']+'/api/health'
    host = urlsplit(env.get('PANEL_ORIGIN','')).netloc or '127.0.0.1:'+env['PANEL_PORT']
    for _ in range(30):
        try:
            with urllib.request.urlopen(urllib.request.Request(address, headers={'Host':host}), timeout=2) as r:
                value = json.load(r)
            if value['status']=='ok' and str(value['pid'])==service(PANEL)['pid']: return
        except (OSError, ValueError, KeyError): pass
        time.sleep(1)
    raise RecoveryError('Restored panel health check failed')

def system_snapshot(backup):
    paths = []
    for name in SYSTEM_FILES:
        path = Path(name)
        if path.is_symlink() or not path.is_file() or path.stat().st_uid != 0:
            raise RecoveryError('Unexpected system integration file')
        paths.append(path)
        dropins = Path(name+'.d')
        if dropins.exists():
            if dropins.is_symlink(): raise RecoveryError('Linked system drop-in directory')
            paths.extend(dropins.rglob('*'))
    hashes = {}
    for path in paths:
        if path.is_dir(): continue
        if path.is_symlink() or not path.is_file(): raise RecoveryError('Unexpected system drop-in')
        relative = str(path).lstrip('/')
        target = backup/'system'/relative
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.copy2(path,target)
        hashes[relative] = digest(target)
    return hashes

def verify(backup):
    data = json.loads((backup/'journal.json').read_text())
    if data['format'] != 1 or digest(backup/'installation.tar') != data['archive_sha256']:
        raise RecoveryError('Backup checksum mismatch')
    if data.get('operator_sha256') and digest(backup/'recovery-drill.py') != data['operator_sha256']:
        raise RecoveryError('Recovery operator checksum mismatch')
    manifest = json.loads((backup/'files.json').read_text())
    if digest(backup/'files.json') != data['manifest_sha256']: raise RecoveryError('Manifest checksum mismatch')
    check_archive(backup/'installation.tar', manifest, Path(data['root']))
    for relative, expected in data['system_files'].items():
        if relative.startswith('/') or '..' in PurePosixPath(relative).parts or digest(backup/'system'/relative) != expected:
            raise RecoveryError('System integration backup mismatch')
    return data, manifest

def extract_verified(backup, restored, data, manifest):
    command(['tar','-xpf',str(backup/'installation.tar'),'-C',str(restored),'--same-owner'],timeout=900)
    if scan_restore(restored,Path(data['root'])) != manifest:
        raise RecoveryError('Restored tree differs from snapshot')
    return database_check(restored)

def return_to_original(root, stage, states):
    # Never reactivate the original if a replacement process cannot stop.
    for unit in states: stop(unit)
    if root.exists(): durable_rename(root,stage/'failed-replacement')
    durable_rename(stage/'original',root)

def rollback_interrupted(backup):
    data,manifest=verify(backup)
    if data['phase'] not in ['restoration_verified','original_moved','replacement_published','recovery_required']:
        raise RecoveryError('Rollback is only for an interrupted recovery drill')
    if CONFIG.read_text().splitlines()!=[data['root'],data['user']]:
        raise RecoveryError('Installed path/user no longer match the recovery journal')
    root,stage=Path(data['root']),Path(data['stage'])
    if stage.resolve()!=stage or stage.parent!=root.parent or not stage.name.startswith('.openflux-recovery-'):
        raise RecoveryError('Unexpected retained directory')
    if not (stage/'original').is_dir() or (stage/'original').is_symlink():
        raise RecoveryError('Retained original is unavailable; inspect the current root and archive')
    if (stage/'failed-replacement').exists(): raise RecoveryError('A prior failed replacement is already retained; inspect it first')
    if scan_restore(stage/'original',root)!=manifest: raise RecoveryError('Retained original changed')
    database_check(stage/'original')
    for relative,expected in data['system_files'].items():
        if digest(Path('/')/relative)!=expected: raise RecoveryError('System integration changed since the snapshot')
    states=data['states']
    if PANEL not in states or any(not re.fullmatch(r'openflux-(?:panel|node@[a-f0-9]{32})\.service',u) for u in states):
        raise RecoveryError('Invalid service journal')
    if any(s['enabled'] not in ['enabled','disabled'] or s['active'] not in ['active','inactive','failed'] for s in states.values()):
        raise RecoveryError('Invalid saved service state')
    try:
        command(['systemctl','disable',PANEL]);stop(PANEL)
        if root.exists() and set(database_check(root))!={u.split('@')[1].split('.')[0] for u in states if u!=PANEL}:
            raise RecoveryError('Managed node set changed; manual review required')
        for unit in states: command(['systemctl','disable',unit])
        return_to_original(root,stage,states);resume(states)
        if states[PANEL]['active']=='active': health_check()
        data['phase']='rolled_back';atomic_json(backup/'journal.json',data);print('ORIGINAL_RESTORED')
    except BaseException:
        data['phase']='recovery_required';atomic_json(backup/'journal.json',data);raise

def drill(backup):
    if CONFIG.is_symlink() or CONFIG.stat().st_uid != 0: raise RecoveryError('Invalid installed configuration')
    root_text, user = CONFIG.read_text().splitlines()
    root = Path(root_text)
    if not re.fullmatch(r'/[A-Za-z0-9_./-]+',root_text) or root.resolve()!=root or root in [Path('/'),Path('/home')]:
        raise RecoveryError('Invalid installation root')
    uid = pwd.getpwnam(user).pw_uid
    if uid==0 or root.stat().st_uid!=uid or backup.is_relative_to(root): raise RecoveryError('Invalid owner or backup location')
    size = int(command(['du','-sb',str(root)]).split()[0])
    if shutil.disk_usage(root.parent).free < size*3+256*1024**2 or shutil.disk_usage(backup.parent).free < size+256*1024**2:
        raise RecoveryError('Insufficient recovery disk space')
    backup.mkdir(mode=0o700, parents=False, exist_ok=False)
    shutil.copyfile(Path(__file__).resolve(),backup/'recovery-drill.py')
    os.chmod(backup/'recovery-drill.py',0o600)
    stage = Path(tempfile.mkdtemp(prefix='.openflux-recovery-',dir=root.parent))
    data = dict(format=1,root=root_text,user=user,stage=str(stage),phase='preparing',states={},system_files={},
                created_at=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),operator_sha256=digest(backup/'recovery-drill.py'))
    journal = backup/'journal.json'
    def save(phase):
        data['phase']=phase;atomic_json(journal,data);print(phase,flush=True)
    def remember(unit):
        current=service(unit)
        if current['active'] not in ['active','inactive','failed'] or current['enabled'] not in ['enabled','disabled']:
            raise RecoveryError('Unstable service state: '+unit)
        data['states'][unit]=current;atomic_json(journal,data)
    save('preparing');swapped=False
    try:
        remember(PANEL);command(['systemctl','disable',PANEL]);stop(PANEL)
        ids=database_check(root)
        for id in ids:
            unit='openflux-node@'+id+'.service';remember(unit)
            command(['systemctl','disable',unit]);stop(unit)
        if (root/'.panel-lock').exists() or (root/'.panel-gate').exists(): raise RecoveryError('Panel lock remains')
        # Keep root integration files as well as all data, accounts and binaries.
        data['system_files']=system_snapshot(backup)
        save('writers_stopped')
        manifest=scan(root);atomic_json(backup/'files.json',manifest)
        data['manifest_sha256']=digest(backup/'files.json')
        command(['tar','--hard-dereference','-cpf',str(backup/'installation.tar'),'-C',str(root),'.'],timeout=900)
        os.chmod(backup/'installation.tar',0o600)
        data['archive_sha256']=digest(backup/'installation.tar');save('snapshot_created')
        verify(backup)
        if scan(root)!=manifest: raise RecoveryError('Files changed while snapshot was being made')
        restored=stage/'restored';restored.mkdir()
        # Absolute links intentionally still name the original installation path.
        # Compare links as data; never follow them while inspecting a staging tree.
        if extract_verified(backup,restored,data,manifest)!=ids: raise RecoveryError('Restored node IDs differ')
        for relative,expected in data['system_files'].items():
            if digest(Path('/')/relative)!=expected: raise RecoveryError('System integration changed during recovery')
        save('restoration_verified')
        durable_rename(root,stage/'original');save('original_moved')
        durable_rename(restored,root);swapped=True;save('replacement_published')
        resume(data['states'])
        if data['states'][PANEL]['active']=='active': health_check()
        save('complete')
        print(json.dumps(dict(restored=True,nodes=len(ids),archive_sha256=data['archive_sha256'],retained_original=str(stage/'original'))))
    except BaseException:
        try:
            if swapped or (stage/'original').exists():
                return_to_original(root,stage,data['states'])
            resume(data['states']);save('rolled_back')
        except BaseException:
            save('recovery_required')
        raise

def durable_rename(source, destination):
    os.rename(source,destination)
    for directory in {source.parent,destination.parent}:
        fd=os.open(directory,os.O_RDONLY)
        try: os.fsync(fd)
        finally: os.close(fd)

def scan_restore(restored, original):
    # Temporarily map absolute link targets for validation without modifying them.
    result={}
    for path in [restored,*sorted(restored.rglob('*'))]:
        info=path.lstat();row=dict(mode=stat.S_IMODE(info.st_mode),uid=info.st_uid,gid=info.st_gid)
        relative=path.relative_to(restored)
        if stat.S_ISLNK(info.st_mode):
            target=os.readlink(path);row.update(kind='link',target=target)
            if not Path(os.path.normpath(original/relative.parent/target)).is_relative_to(original): raise RecoveryError('Unexpected restored link')
        elif stat.S_ISREG(info.st_mode): row.update(kind='file',size=info.st_size,sha256=digest(path))
        elif stat.S_ISDIR(info.st_mode): row.update(kind='directory')
        else: raise RecoveryError('Unexpected restored special file')
        result[str(relative)]=row
    return result

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=['drill','verify','rollback']);parser.add_argument('backup',type=Path)
    args=parser.parse_args()
    if os.geteuid()!=0: raise RecoveryError('Run as root')
    os.umask(0o077)
    backup=args.backup.absolute()
    if backup.resolve()!=backup: raise RecoveryError('Linked backup path')
    if args.command!='drill' and (backup.stat().st_uid!=0 or backup.stat().st_mode&0o077):
        raise RecoveryError('Backup must be a private root-owned directory')
    if args.command=='verify':
        data,manifest=verify(backup)
        with tempfile.TemporaryDirectory(prefix='.verification-',dir=backup) as temporary:
            extract_verified(backup,Path(temporary),data,manifest)
        print('BACKUP_FILES_AND_SQLITE_VERIFIED');return
    # Cooperate with both the installer and legacy migration tool.
    Path('/run/openflux-panel-installer').mkdir(mode=0o700,exist_ok=True)
    with open('/run/openflux-panel-installer/lock','a') as installer_lock, open('/run/openflux-panel-migration.lock','a') as migration_lock:
        fcntl.flock(installer_lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        fcntl.flock(migration_lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if args.command=='rollback': rollback_interrupted(backup)
        else: drill(backup)

if __name__=='__main__':
    try: main()
    except Exception as error:
        print(str(error) if isinstance(error,RecoveryError) else 'Recovery failed; inspect the private journal',flush=True)
        raise SystemExit(1)
