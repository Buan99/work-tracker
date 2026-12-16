from backend import services, storage
from tests.workspace_fixture import WorkspaceTest


class WorkflowTest(WorkspaceTest):
    def test_issue_settings_default_empty_and_keep_local_template(self):
        self.assertEqual(storage.load_settings()['issue_config'], {
            'url_template': '', 'default_project': 'DEMO',
        })
        issue_config = {
            'url_template': 'https://jira.example.com/browse/{id}',
            'default_project': 'LOCAL',
        }
        services.update_settings({'issue_config': issue_config})
        self.assertEqual(storage.load_settings()['issue_config'], issue_config)
        task = services.create_task({'title': '本地工单', 'issues': ['123']})['task']
        self.assertEqual(task['issues'], ['LOCAL-123'])
        services.update_settings({'issue_config': {**issue_config, 'url_template': ''}})
        self.assertEqual(storage.load_settings()['issue_config']['url_template'], '')

    def test_parent_cycle_detach_and_inheritance(self):
        root = services.create_task({'title': '项目', 'issues': ['100', '100']})['task']
        middle = services.create_task({'title': '子', 'parent_id': root['id']})['task']
        leaf = services.create_task({'title': '孙', 'parent_id': middle['id']})['task']
        self.assertEqual(leaf['issues'], ['DEMO-100'])
        services.update_task(leaf['id'], {'issues': []})
        with self.assertRaises(services.ServiceError):
            services.update_task(root['id'], {'parent_id': leaf['id']})
        services.delete_task(middle['id'], 'detach')
        saved = storage.load_tasks()[1]
        self.assertEqual(saved['parent_id'], root['id'])
        self.assertEqual(saved['issues'], [])
        services.delete_task(root['id'], 'delete')
        self.assertEqual(storage.load_tasks(), [])

    def test_domain_migration(self):
        domains = storage.load_settings()['domains']
        source, target = domains[0]['id'], domains[1]['id']
        task = services.create_task({'title': '保留', 'domain_id': source})['task']
        services.update_settings({'domains': domains[1:], 'domain_migrations': {source: target}})
        saved, = storage.load_tasks()
        self.assertEqual(saved['id'], task['id'])
        self.assertEqual(saved['domain_id'], target)

    def test_merge_and_reopen(self):
        services.update_settings({'ui': {'auto_done_on_all_branches_merged': True}})
        task = services.create_task({'title': '合入', 'branches': ['main']})['task']
        branch = dict(task['branches'][0], status='merged', regr_case='writing')
        task = services.update_task(task['id'], {'branches': [branch]})['task']
        self.assertEqual(task['status'], 'done')
        self.assertTrue(task['completed_at'] and task['branches'][0]['merged_at'])
        branch = dict(task['branches'][0], status='dev')
        task = services.update_task(task['id'], {'branches': [branch], 'status': 'dev'})['task']
        self.assertIsNone(task['completed_at'])
        self.assertIsNone(task['branches'][0]['merged_at'])
        self.assertEqual(task['branches'][0]['regr_case'], 'writing')
