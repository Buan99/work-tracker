from unittest.mock import patch

from backend import backup, services, storage
from tests.workspace_fixture import WorkspaceTest


class TrashTest(WorkspaceTest):
    def create(self, title, **fields):
        return services.create_task({'title': title, **fields})['task']['id']

    def test_tree_and_screenshot_round_trip(self):
        root = self.create('项目', is_project=True)
        child = self.create('子', parent_id=root, bucket='waiting')
        leaf = self.create('孙', parent_id=child, status='done', todos=['验收'], completed_todos=['验收'])
        services.upload_attachment(leaf, 'image/png', b'example')
        original = storage.load_tasks()
        other = self.create('其他')
        entry = services.delete_task(root, 'delete')['trash_id']
        services.update_task(other, {'title': '最新'})
        self.assertEqual(services.list_trash()[0]['count'], 3)
        self.assertEqual(storage.cleanup_orphan_assets()['kept_count'], 1)
        services.change_trash(entry)
        self.assertEqual(storage.load_tasks()[:3], original)
        self.assertEqual(storage.load_tasks()[-1]['title'], '最新')
        self.assertFalse(services.list_trash())

    def test_detach_and_reparent(self):
        root = self.create('父')
        child = self.create('子', parent_id=root)
        moved = self.create('改挂', parent_id=root)
        other = self.create('其他')
        entry = services.delete_task(root)['trash_id']
        services.update_task(child, {'notes': '保留新内容'})
        services.update_task(moved, {'parent_id': other})
        services.change_trash(entry)
        saved = {t['id']: t for t in storage.load_tasks()}
        self.assertEqual(saved[child]['parent_id'], root)
        self.assertEqual(saved[child]['notes'], '保留新内容')
        self.assertEqual(saved[moved]['parent_id'], other)

    def test_expire_at_30_days(self):
        task = self.create('到期')
        services.upload_attachment(task, 'image/png', b'example')
        with patch.object(services, 'now_iso', return_value='2026-12-15T18:30:00+08:00'):
            entry = services.delete_task(task)['trash_id']
        with patch.object(services, 'now_iso', return_value='2027-01-14T18:29:59+08:00'):
            self.assertEqual(len(services.list_trash()), 1)
        with patch.object(services, 'now_iso', return_value='2027-01-14T18:30:00+08:00'):
            with self.assertRaises(services.ServiceError):
                services.change_trash(entry)
        self.assertFalse(storage.load_trash())
        with storage.DATA_LOCK:
            self.assertFalse(list(storage.ASSETS_DIR.iterdir()))

    def test_shared_image_survives_purge_and_zip_restore(self):
        task = self.create('同一任务')
        services.upload_attachment(task, 'image/png', b'example')
        raw = backup.export_zip()
        entry = services.delete_task(task)['trash_id']
        backup.restore(raw, backup.restore(raw)['revision'])
        with self.assertRaises(services.ServiceError):
            services.change_trash(entry)
        services.change_trash(entry, purge=True)
        self.assertEqual(storage.cleanup_orphan_assets()['kept_count'], 1)

    def test_missing_parent_and_domain(self):
        parent = self.create('父')
        child = self.create('子', parent_id=parent, domain_id='dom_1')
        entry = services.delete_task(child)['trash_id']
        services.delete_task(parent)
        services.update_settings({'domains': []})
        restored = services.change_trash(entry)['tasks'][0]
        self.assertIsNone(restored['domain_id'])
        self.assertIsNone(restored['parent_id'])

    def test_failed_move_rolls_back(self):
        task = self.create('待删除')
        write = storage.atomic_write_json

        def fail(path, value):
            if path == storage.TASKS_FILE and value == []:
                raise OSError('磁盘写入失败')
            write(path, value)

        with patch.object(storage, 'atomic_write_json', side_effect=fail):
            with self.assertRaises(OSError):
                services.delete_task(task)
        self.assertEqual(storage.load_tasks()[0]['id'], task)
        self.assertEqual(storage.load_trash(), [])
