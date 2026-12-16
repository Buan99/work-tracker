"""工作台新增字段的兼容性与持久化测试；使用临时目录，不访问个人数据。"""

from backend import services, storage
from tests.workspace_fixture import WorkspaceTest


class TaskPreferencesTest(WorkspaceTest):
    def test_legacy_task(self):
        old = dict(id='t_old', title='旧记录', todos=['验证', '评审'], bucket='waiting', status='pr')
        storage.save_tasks([old])
        self.assertEqual(services.get_bootstrap_data()['tasks'], [old])
        services.update_task('t_old', {'pinned': True, 'completed_todos': ['验证']})
        task = storage.load_tasks()[0]
        self.assertTrue(task['pinned'])
        self.assertEqual(task['completed_todos'], ['验证'])
        for key, value in old.items():
            self.assertEqual(task[key], value)
        services.update_task('t_old', {'pinned': False})
        self.assertFalse(storage.load_tasks()[0]['pinned'])

    def test_checklist_subset_and_removal(self):
        task = services.create_task(dict(
            title='示例', todos='甲，乙，甲', completed_todos=['乙', '无效', '甲', '甲'], pinned=True,
        ))['task']
        self.assertEqual(task['completed_todos'], ['甲', '乙'])
        self.assertEqual(task['status'], 'todo')
        services.update_task(task['id'], {'todos': ['乙']})
        services.update_task(task['id'], {'todo': '甲，乙'})
        updated = storage.load_tasks()[0]
        self.assertEqual(updated['completed_todos'], ['乙'])
        self.assertTrue(updated['pinned'])
        services.update_task(task['id'], {'completed_todos': []})
        self.assertEqual(storage.load_tasks()[0]['completed_todos'], [])

    def test_density_and_theme(self):
        storage.save_settings({'ui': {'theme': 'light'}})
        ui = storage.load_settings()['ui']
        self.assertFalse(ui['compact'])
        services.update_settings({'ui': {**ui, 'compact': True}})
        self.assertEqual(storage.load_settings()['ui'], {**ui, 'compact': True})
