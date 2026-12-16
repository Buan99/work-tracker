import io
import zipfile
from datetime import datetime, timedelta
from unittest.mock import patch

from backend import backup, backup_center as center, scheduled_backup as schedule, services, storage
from tests.workspace_fixture import WorkspaceTest


class BackupCenterTest(WorkspaceTest):
    def setUp(self):
        super().setUp()
        self.now = datetime(2026, 12, 15, 9)
        self.task = services.create_task({'title': '界面测试', 'notes': '验证压缩' * 200})['task']

    def test_compression_and_legacy(self):
        raw = backup.export_zip()
        old = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(raw)) as compressed, zipfile.ZipFile(old, 'w') as stored:
            for name in compressed.namelist():
                stored.writestr(name, compressed.read(name))
        self.assertLess(len(raw), len(old.getvalue()))
        self.assertEqual(backup.read_zip(raw), backup.read_zip(old.getvalue()))

    def test_rotating_snapshots(self):
        schedule.run_once(now=self.now)
        services.update_task(self.task['id'], {'title': '修改'})
        schedule.run_once(now=self.now + timedelta(minutes=29))
        self.assertEqual(len(center.paths('intraday')), 1)
        schedule.run_once(now=self.now + timedelta(minutes=30))
        schedule.run_once(now=self.now + timedelta(minutes=60))
        self.assertEqual(len(center.paths('intraday')), 2)
        for index in range(3, 16):
            services.update_task(self.task['id'], {'title': f'修改 {index}'})
            schedule.run_once(now=self.now + timedelta(minutes=30 * index))
        files = center.paths('intraday')
        self.assertEqual(len(files), 12)
        self.assertEqual(backup.read_zip(files[0].read_bytes())[1][0]['title'], '修改 15')

    def test_policy_and_manual_delete(self):
        center.policy({**center.DEFAULTS, 'intraday': 0, 'monthly': 0})
        with self.assertRaises(services.ServiceError):
            center.policy({**center.DEFAULTS, 'daily': -1})
        schedule.run_once(now=self.now)
        center.manual()
        listing = center.history(force=True)['items']
        records = {row['kind']: row for row in listing}
        self.assertEqual(set(records), {'manual', 'daily', 'weekly'})
        self.assertEqual(backup.read_zip(center.read(records['manual']['id'])[1])[1][0], self.task)
        with self.assertRaises(services.ServiceError):
            center.delete(records['daily']['id'])
        center.delete(records['manual']['id'])
        self.assertFalse(center.paths('manual'))

    def test_shared_files_and_corruption(self):
        schedule.run_once(now=self.now)
        items = center.history()
        self.assertEqual(len(items['items']), 4)
        actual = {(p.stat().st_dev, p.stat().st_ino): p.stat().st_size
                  for p in (storage.DATA_DIR / 'backups').rglob('*.zip')}
        self.assertEqual(items['bytes'], sum(actual.values()))
        target = center.paths('weekly')[0]
        storage.atomic_write_bytes(target, b'broken')
        self.assertEqual(sum(bool(r['error']) for r in center.history(True)['items']), 1)
        schedule.run_once(now=self.now)
        self.assertTrue(all(not r['error'] for r in center.history()['items']))

    def test_link_fallback(self):
        with patch('os.link', side_effect=OSError('unsupported')):
            schedule.run_once(now=self.now)
        data = center.history()
        self.assertEqual(data['bytes'], sum(row['bytes'] for row in data['items']))
        self.assertEqual(len(data['items']), 4)

    def test_emergency_restore_requires_confirmation_and_keeps_raw(self):
        raw = backup.export_zip()
        with storage.DATA_LOCK:
            storage.atomic_write_bytes(storage.TASKS_FILE, b'{invalid')
        info = backup.restore(raw)
        self.assertTrue(info['emergency'])
        with self.assertRaises(services.ServiceError):
            backup.restore(raw, info['revision'])
        result = backup.restore(raw, info['revision'], emergency=True)
        with storage.DATA_LOCK:
            folder = storage.DATA_DIR.parent / result['snapshot']
            self.assertEqual((folder / 'tasks.json.raw').read_bytes(), b'{invalid')
        self.assertEqual(storage.load_tasks(), [self.task])
