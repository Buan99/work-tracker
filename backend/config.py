"""全局路径常量、状态枚举、校验正则与默认配置。"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = BASE_DIR / "data"
ASSETS_DIR = DATA_DIR / "assets"
TMP_DIR = DATA_DIR / "tmp"
SETTINGS_FILE = DATA_DIR / "settings.json"
TASKS_FILE = DATA_DIR / "tasks.json"

VALID_BUCKETS = {"active", "waiting", "backlog"}
VALID_STATUSES = {"todo", "dev", "pr", "ci", "blocked", "done"}
VALID_BRANCH_STATUSES = {"pending", "dev", "pr", "ci", "blocked", "merged"}
VALID_REGR_CASE_STATUSES = {"na", "todo", "writing", "pr", "done"}

ALLOWED_IMAGE_EXTS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
}

SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB

DEFAULT_SETTINGS: dict[str, Any] = {
    "issue_config": {
        "url_template": "",
        "default_project": "DEMO",
    },
    "domains": [
        {"id": "dom_1", "name": "核心开发", "color": "#2563eb", "order": 1},
        {"id": "dom_2", "name": "缺陷修复", "color": "#dc2626", "order": 2},
        {"id": "dom_3", "name": "工程基建", "color": "#059669", "order": 3},
    ],
    "preset_branches": ["main", "release/1.x"],
    "ui": {
        "theme": "dark-soft",
        "compact": False,
        "default_group_by": "domain",
        "auto_done_on_all_branches_merged": False,
    },
}
