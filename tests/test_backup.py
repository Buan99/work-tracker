import io
import json
import zipfile
from unittest.mock import patch

from backend import backup, services, storage
from tests.workspace_fixture import WorkspaceTest


class BackupTest(WorkspaceTest):
    def setUp(self):
        super().setUp()
        self.task = services.create_task({'title': '项目', 'pinned': True})['task']
        services.create_task({'title': '子任务', 'parent_id': self.task['id'], 'todos': ['回归']})
        services.upload_attachment(self.task['id'], 'image/png', b'example-image')
        self.original = storage.load_tasks()
        self.raw = backup.export_zip()

    def test_restore_and_undo(self):
        services.delete_task(self.task['id'], 'delete')
        storage.save_settings({'ui': {'theme': 'light'}})
        preview = backup.restore(self.raw)
        self.assertEqual((preview['tasks'], preview['current_tasks'], preview['images']), (2, 0, 1))
        self.assertEqual(storage.load_tasks(), [])
        result = backup.restore(self.raw, preview['revision'])
        self.assertEqual(storage.load_tasks(), self.original)
        self.assertEqual(storage.load_settings()['ui']['theme'], 'dark-soft')
        with storage.DATA_LOCK:
            name = self.original[0]['attachments'][0]['filename']
            self.assertEqual((storage.ASSETS_DIR / name).read_bytes(), b'example-image')
            snapshot = (storage.DATA_DIR.parent / result['snapshot']).read_bytes()
        backup.restore(snapshot, backup.restore(snapshot)['revision'])
        self.assertEqual(storage.load_tasks(), [])
        self.assertEqual(storage.load_settings()['ui']['theme'], 'light')

    def test_preview_conflict(self):
        revision = backup.restore(self.raw)['revision']
        services.create_task({'title': '后来添加'})
        with self.assertRaises(services.ServiceError) as caught:
            backup.restore(self.raw, revision)
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(len(storage.load_tasks()), 3)

    def test_invalid_backups_leave_data_unchanged(self):
        with zipfile.ZipFile(io.BytesIO(self.raw)) as archive:
            entries = {name: archive.read(name) for name in archive.namelist()}
        cycle = json.loads(entries['tasks.json'])
        cycle[0]['parent_id'] = cycle[1]['id']
        for variant in [dict(entries, extra=b'unexpected'), {**entries, 'tasks.json': backup.encode(cycle)},
                        {k: v for k, v in entries.items() if not k.startswith('assets/')}]:
            output = io.BytesIO()
            with zipfile.ZipFile(output, 'w') as archive:
                for name, content in variant.items():
                    archive.writestr(name, content)
            with self.assertRaises(services.ServiceError):
                backup.restore(output.getvalue())
        with self.assertRaises(services.ServiceError):
            backup.restore(self.raw[:16])
        self.assertEqual(storage.load_tasks(), self.original)

    def test_image_conflict_and_size_limit(self):
        revision = backup.restore(self.raw)['revision']
        name = self.original[0]['attachments'][0]['filename']
        with storage.DATA_LOCK:
            path = storage.ASSETS_DIR / name
            storage.atomic_write_bytes(path, b'other-image')
        with self.assertRaises(services.ServiceError):
            backup.restore(self.raw, revision)
        with storage.DATA_LOCK:
            self.assertEqual(path.read_bytes(), b'other-image')
        with patch.object(backup, 'MAX_BACKUP_BYTES', len(self.raw) - 1):
            with self.assertRaises(services.ServiceError):
                backup.restore(self.raw)
        self.assertEqual(storage.load_tasks(), self.original)

    def test_unreferenced_files_not_exported(self):
        with storage.DATA_LOCK:
            storage.atomic_write_bytes(storage.ASSETS_DIR / 'unused.png', b'unused')
        with zipfile.ZipFile(io.BytesIO(backup.export_zip())) as archive:
            self.assertNotIn('assets/unused.png', archive.namelist())
            self.assertEqual(len(archive.namelist()), 4)

    def test_write_failure_and_interruption(self):
        old = storage.load_settings()
        new = {**old, 'ui': {**old['ui'], 'theme': 'light'}}
        write = storage.atomic_write_json
        for error in (OSError, KeyboardInterrupt):
            def fail_second_write(target, data):
                if target == storage.TASKS_FILE and data == []:
                    raise error()
                write(target, data)

            with patch.object(storage, 'atomic_write_json', side_effect=fail_second_write):
                with self.assertRaises(error):
                    storage.replace_records(new, [])
            storage.ensure_storage()
            self.assertEqual(storage.load_settings(), old)
            self.assertEqual(storage.load_tasks(), self.original)
