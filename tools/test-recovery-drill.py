import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('recovery',Path(__file__).with_name('recovery-drill.py'))
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)

class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.parent=Path(self.temp.name);self.root=self.parent/'installation';self.root.mkdir(mode=0o750)
        (self.root/'data').mkdir(mode=0o700)
        (self.root/'data/secret').write_bytes(b'private fixture');os.chmod(self.root/'data/secret',0o600)
        (self.root/'absolute-link').symlink_to(self.root/'data/secret')
        (self.root/'relative-link').symlink_to('data/secret')
        (self.root/'directory-link').symlink_to(self.root/'data',target_is_directory=True)
        db=sqlite3.connect(self.root/'data/panel.sqlite3')
        db.executescript('CREATE TABLE jobs(holds_lock INTEGER); CREATE TABLE managed_nodes(node_id TEXT);');db.close()
        self.backup=self.parent/'backup';self.backup.mkdir(mode=0o700)

    def test_health_uses_actual_listener_and_origin(self):
        for listen, target in [('192.0.2.10','192.0.2.10'), ('0.0.0.0','127.0.0.1'), ('','127.0.0.1')]:
            env = f'PANEL_HOST={listen} PANEL_PORT=8080 PANEL_ORIGIN=https://panel.example'
            with patch.object(r,'command',return_value=env), patch.object(r,'service',return_value={'pid':'42'}), \
                    patch.object(r.urllib.request,'urlopen',return_value=io.BytesIO(b'{"status":"ok","pid":42}')) as fetch:
                r.health_check()
                request = fetch.call_args.args[0]
                self.assertEqual(request.full_url, f'http://{target}:8080/api/health')
                self.assertEqual(request.get_header('Host'),'panel.example')

    def snapshot(self):
        manifest=r.scan(self.root);r.atomic_json(self.backup/'files.json',manifest)
        r.command(['tar','--hard-dereference','-cpf',str(self.backup/'installation.tar'),'-C',str(self.root),'.'])
        data=dict(format=1,root=str(self.root),system_files={},archive_sha256=r.digest(self.backup/'installation.tar'),manifest_sha256=r.digest(self.backup/'files.json'))
        r.atomic_json(self.backup/'journal.json',data)
        return data,manifest

    def test_real_archive_preserves_secrets_permissions_and_links_without_following_them(self):
        data,manifest=self.snapshot();self.assertEqual(r.verify(self.backup),(data,manifest))
        target=self.parent/'restored';target.mkdir()
        r.extract_verified(self.backup,target,data,manifest)
        self.assertEqual(r.scan_restore(target,self.root),manifest)
        self.assertEqual((target/'data/secret').stat().st_mode&0o777,0o600)

    def test_corrupt_archive_fails_before_extraction(self):
        self.snapshot()
        with open(self.backup/'installation.tar','r+b') as f:f.seek(2048);f.write(b'changed')
        with self.assertRaisesRegex(r.RecoveryError,'checksum'):r.verify(self.backup)

    def test_stale_partial_journal_does_not_block_recovery(self):
        (self.backup/'journal.partial').write_text('interrupted')
        (self.backup/'.journal.json.old.partial').write_text('interrupted')
        r.atomic_json(self.backup/'journal.json',{'phase':'rolled_back'})
        self.assertEqual(json.loads((self.backup/'journal.json').read_text()),{'phase':'rolled_back'})
        self.assertEqual((self.backup/'journal.json').stat().st_mode&0o777,0o600)

    def test_external_links_and_special_files_refused(self):
        (self.root/'external').symlink_to('/etc/passwd')
        with self.assertRaises(r.RecoveryError):r.scan(self.root)
        (self.root/'external').unlink();os.mkfifo(self.root/'fifo')
        with self.assertRaises(r.RecoveryError):r.scan(self.root)

    def test_archive_cannot_write_through_link_or_parent_traversal(self):
        archive=self.backup/'crafted.tar'
        for name in ['../escape','/absolute','link/secret']:
            with self.subTest(name=name),tarfile.open(archive,'w') as f:
                item=tarfile.TarInfo(name);item.size=1;f.addfile(item,io.BytesIO(b'x'))
            manifest={name:dict(kind='file',mode=0o644,uid=0,gid=0,size=1),'link':dict(kind='link',target='data')}
            with self.assertRaises(r.RecoveryError):r.check_archive(archive,manifest,self.root)

    def test_unfinished_job_blocks_restore(self):
        db=sqlite3.connect(self.root/'data/panel.sqlite3');db.execute('INSERT INTO jobs VALUES (1)');db.commit();db.close()
        with self.assertRaisesRegex(r.RecoveryError,'Unfinished'):r.database_check(self.root)

    def test_failed_stop_never_replaces_tree_or_restarts_original(self):
        stage=self.parent/'stage';stage.mkdir();(stage/'original').mkdir()
        (stage/'original/marker').write_text('original')
        with patch.object(r,'stop',side_effect=[None,r.RecoveryError('still running')]),patch.object(r,'resume') as resume:
            with self.assertRaises(r.RecoveryError):r.return_to_original(self.root,stage,{'panel':{},'node':{}})
            resume.assert_not_called()
        self.assertTrue((self.root/'data/secret').exists());self.assertTrue((stage/'original/marker').exists())
        self.assertFalse((stage/'failed-replacement').exists())

    def test_successful_rollback_retains_failed_tree(self):
        stage=self.parent/'stage';stage.mkdir();(stage/'original').mkdir();(stage/'original/marker').write_text('original')
        with patch.object(r,'stop') as stop:
            r.return_to_original(self.root,stage,{'panel':{},'node':{}})
            self.assertEqual(stop.call_count,2)
        self.assertTrue((self.root/'marker').exists());self.assertTrue((stage/'failed-replacement/data/secret').exists())

    def interrupted(self):
        data,manifest=self.snapshot()
        stage=self.parent/'.openflux-recovery-test';stage.mkdir()
        restored=stage/'restored';restored.mkdir();r.extract_verified(self.backup,restored,data,manifest)
        r.durable_rename(self.root,stage/'original');r.durable_rename(restored,self.root)
        config=self.parent/'config';config.write_text(str(self.root)+'\nfixture\n')
        data.update(user='fixture',stage=str(stage),phase='replacement_published',
                    states={r.PANEL:dict(enabled='enabled',active='active',pid='123')})
        r.atomic_json(self.backup/'journal.json',data)
        return data,stage,config

    def test_interrupted_drill_can_restore_original_and_health(self):
        data,stage,config=self.interrupted()
        (self.root/'replacement-marker').write_text('failed copy')
        with patch.object(r,'CONFIG',config),patch.object(r,'command'),patch.object(r,'stop'),patch.object(r,'resume') as resume,patch.object(r,'health_check') as health:
            r.rollback_interrupted(self.backup)
            resume.assert_called_once_with(data['states']);health.assert_called_once()
        self.assertEqual(json.loads((self.backup/'journal.json').read_text())['phase'],'rolled_back')
        self.assertFalse((self.root/'replacement-marker').exists())
        self.assertTrue((stage/'failed-replacement/replacement-marker').exists())

    def test_completed_or_changed_original_cannot_be_rolled_back(self):
        data,stage,config=self.interrupted()
        with patch.object(r,'CONFIG',config),patch.object(r,'command') as command:
            data['phase']='complete';r.atomic_json(self.backup/'journal.json',data)
            with self.assertRaisesRegex(r.RecoveryError,'interrupted'):r.rollback_interrupted(self.backup)
            data['phase']='replacement_published';r.atomic_json(self.backup/'journal.json',data)
            (stage/'original/data/secret').write_bytes(b'changed')
            with self.assertRaisesRegex(r.RecoveryError,'original changed'):r.rollback_interrupted(self.backup)
            command.assert_not_called()

if __name__=='__main__':unittest.main()
