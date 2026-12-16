from datetime import date, timedelta
from unittest.mock import patch

from backend import backup, scheduled_backup as schedule, services, storage
from tests.workspace_fixture import WorkspaceTest


class ScheduledBackupTest(WorkspaceTest):
    def setUp(self):
        super().setUp()
        self.root = storage.DATA_DIR / 'backups'
        self.task = services.create_task({'title': '测试任务'})['task']
        services.upload_attachment(self.task['id'], 'image/png', b'test-image')

    def dates(self, kind):
        return sorted(start for _, start in schedule.archives(self.root / kind))

    def test_first_run_and_restart(self):
        day = date(2026, 12, 15)
        with patch.object(backup, 'export_zip', wraps=backup.export_zip) as export:
            schedule.run_once(day)
            schedule.run_once(day)
            export.assert_called_once()
        self.assertIsNone(schedule.status()['error'])
        self.assertTrue(all(schedule.status()['latest'].values()))
        for kind, expected in [('daily', day), ('weekly', date(2026, 12, 14)), ('monthly', date(2026, 12, 1))]:
            self.assertEqual(self.dates(kind), [expected])
            file, = (self.root / kind).glob('*.zip')
            preview = backup.restore(file.read_bytes())
            self.assertEqual((preview['tasks'], preview['images']), (1, 1))

    def test_calendar_windows(self):
        # 跨闰年、跨年周、月界；每个自然周期至多一份。
        for month in range(1, 13):
            schedule.run_once(date(2024, month, 1))
        end = date(2025, 1, 1)
        for delta in range(28, -1, -1):
            schedule.run_once(end - timedelta(days=delta))
        self.assertEqual(self.dates('daily'), [end - timedelta(days=d) for d in range(6, -1, -1)])
        self.assertEqual(self.dates('weekly'), [date(2024, 12, d) for d in (9, 16, 23, 30)])
        self.assertEqual(self.dates('monthly'), [date(2024, m, 1) for m in range(2, 13)] + [end])
        self.assertEqual(schedule.periods(date(2024, 2, 29))['monthly'][1], date(2023, 3, 1))

    def test_downtime_and_unrelated_files(self):
        schedule.run_once(date(2024, 1, 1))
        extra = [self.root / 'before-restore-20240101.zip', self.root / 'daily' / 'work-tracker-2024-01-01.zip',
                 self.root / 'weekly' / 'other.zip', self.root / 'monthly' / 'work-tracker-auto-2024-13-99.zip']
        for path in extra:
            path.write_bytes(b'keep')
        schedule.run_once(date(2026, 12, 15))
        for path in extra:
            self.assertEqual(path.read_bytes(), b'keep')
        for kind in ('daily', 'weekly', 'monthly'):
            self.assertEqual(len(self.dates(kind)), 1)

    def test_failed_write_preserves_history_and_retries(self):
        old = date(2024, 1, 1)
        new = date(2026, 12, 15)
        schedule.run_once(old)
        with patch.object(storage, 'atomic_write_bytes', side_effect=OSError('disk full')):
            schedule.run_once(new)
        self.assertIn('disk full', schedule.status()['error'])
        self.assertEqual(self.dates('daily'), [old])
        schedule.run_once(new)
        self.assertIsNone(schedule.status()['error'])
        self.assertEqual(self.dates('daily'), [new])
