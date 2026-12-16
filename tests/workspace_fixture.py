from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from backend import services, storage


class WorkspaceTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'data'
        paths = patch.multiple(
            storage, DATA_DIR=root, ASSETS_DIR=root / 'assets',
            TASKS_FILE=root / 'tasks.json', SETTINGS_FILE=root / 'settings.json',
        )
        paths.start()
        self.addCleanup(paths.stop)
        service_assets = patch.object(services, 'ASSETS_DIR', root / 'assets')
        service_assets.start()
        self.addCleanup(service_assets.stop)
        storage.ensure_storage()
