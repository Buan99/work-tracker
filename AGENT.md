# AGENT.md

本文件为在 `work-tracker` 仓库中协作开发与维护的 AI Agent 及开发者提供架构上下文、核心不变量、业务规则与变更规范。

## 1. 项目定位与硬性约束

- **产品形态**：本地单机 Web 应用，浏览器作为纯 UI 操作界面，免手动编辑配置文件或 Markdown。
- **零第三方依赖（硬红线）**：
  - 后端仅允许使用 **Python 3 标准库**，禁止引入需要 `pip install` 的任何第三方包。
  - 前端仅允许使用原生 **HTML5 / CSS3 / ES6+ JavaScript**，禁止引入 npm 构建链、前端框架或外部 CDN 资源（需在公司内网离线环境稳定运行）。
- **网络与安全约束**：
  - HTTP 服务默认仅绑定 `127.0.0.1`（禁止默认改为 `0.0.0.0`，避免触发 Windows 防火墙弹窗）。
  - 默认监听端口 `8765`，遇端口冲突自动递增顺延（最多尝试 100 个端口）。
- **代码与个人数据隔离**：
  - `data/` 目录已加入 `.gitignore`，**绝不将个人配置、工作任务或截图提交到公网 Git 代码仓**。
  - 首次启动由 `backend/storage.py` 的 `ensure_storage()` 自动生成 `data/settings.json`、`data/tasks.json` 与 `data/assets/`；如需跨机备份工作数据，将 `data/` 单独初始化为公司内网 Git 私有仓。
  - 所有 JSON 文件必须为 **UTF-8 无 BOM、统一 LF (`\n`) 换行符**，写盘必须走“同目录临时文件 → `flush` + `os.fsync` → `os.replace()` 原子替换”。
  - 持久化文件路径统一使用相对路径与正斜杠 `/`（如 `data/assets/20261206_195400_a1b2c3.png`）。

## 2. 目录结构与模块职责

```text
work-tracker/
├── README.md                # 项目使用说明
├── AGENT.md                 # 架构上下文、核心不变量与 AI Agent 协作指南
├── .gitignore               # 忽略 data/ 个人配置与工作数据及缓存文件
├── start.bat                # Windows 10 一键启动脚本（启动前自动 git pull，CRLF，兼容中文/空格路径）
├── sync.bat                 # Windows 10 一键提交并推送代码变更到 Git 远端
├── server.py                # 轻量启动入口（CLI 参数解析、端口顺延绑定、自动拉起浏览器）
├── backend/                 # Python 标准库分层后端包
│   ├── __init__.py          # 包声明
│   ├── config.py            # 路径常量、合法枚举集合、正则与 DEFAULT_SETTINGS
│   ├── models.py            # 纯函数数据规范化（时间戳、Issue、Branch/regr_case、Todos、附件）
│   ├── storage.py           # 线程安全 DATA_LOCK、原子读写与孤儿图片清理
│   ├── backup.py            # ZIP 备份、校验、恢复与冲突检查
│   ├── backup_center.py     # 备份列表、校验缓存、策略和文件管理
│   ├── scheduled_backup.py  # 本机日内、日、周、月定时备份与保留策略
│   ├── plugin_manager.py    # 可信内置插件注册、静态资源、API 分发与临时清理
│   ├── services.py          # 核心业务用例（任务 CRUD、防环校验、领域迁移、附件管理）与 ServiceError
│   └── http_handler.py      # HTTP 路由适配、JSON 编解码、静态资源与防路径穿越图片流服务
├── static/
│   ├── index.html           # 单页应用骨架（Current Todo / Done 汇总 / 设置 / 右侧抽屉 / 模态框）
│   ├── style.css            # 双主题样式（dark-soft 护眼深色 / light 浅色）
│   ├── app.js               # 启动、视图调度与全局事件
│   ├── js/                  # 原生 ES 模块，含状态、任务索引、工作台、汇总、设置和备份
│   ├── icon.png             # 256×256 应用图标
│   ├── favicon.svg          # 矢量 Favicon
│   └── favicon.ico          # 多尺寸 Windows 快捷方式图标
├── plugins/                 # 内置工具：清单、Python 入口和各自的前端资源
│   └── slicer/              # 长图切分、Windows 剪贴板及 PDF 导出
└── data/                    # 首次启动自动生成（已被 .gitignore 忽略）
    ├── backups/             # 恢复前快照及 daily、weekly、monthly 自动备份
    ├── settings.json        # Issue 模板、领域列表、常用分支、界面偏好
    ├── tasks.json           # 全量任务与多分支进度数组
    ├── trash.json           # 本地回收站批次，保留 30 天，不随 ZIP 覆盖
    └── assets/              # 任务截图目录
```

## 3. 本地运行与验证命令

- **启动服务（Windows 双击）**：运行 `start.bat`（内部执行 `chcp 65001`、`cd /d "%~dp0"`，若已关联 Git 远端则先执行 `git pull --rebase --autostash`，再调用 `server.py --open-browser`）。
- **命令行启动（调试/指定端口）**：
  ```bash
  python server.py --host 127.0.0.1 --port 8765
  ```
- **语法检查（每次修改后必跑）**：
  ```bash
  python -m py_compile server.py backend/*.py plugins/slicer/*.py
  node --check static/app.js
  ```

## 4. 数据模型与核心不变量

### 4.1 `data/settings.json`

- `issue_config`：`url_template`（默认留空，不生成链接；支持 `{project}` 与 `{id}` 占位符）、`default_project`（默认 `DEMO`）。
- `domains`：`{ id, name, color, order }` 数组，按 `order` 升序排列。
- `preset_branches`：常用分支名称字符串数组（如 `["main", "release/1.x"]`）。
- `ui`：`compact`（布尔值，默认 false）、`theme`（`dark-soft` | `light`）、`default_group_by`（`domain` | `status` | `project`）、`auto_done_on_all_branches_merged`（布尔值）。

### 4.2 `data/tasks.json`

| 字段 | 类型 / 枚举 | 维护规则 |
| --- | --- | --- |
| `id` | string (`t_YYYYMMDDHHMMSS_<hex>`) | 服务端生成，创建后不可变 |
| `parent_id` | string \| null | 支持任意多级子任务嵌套；服务端校验禁止父子循环引用 |
| `is_project` | boolean | 为 `true` 时表示长期父项目容器，`parent_id` 强制为 `null` |
| `domain_id` | string \| null | 必须存在于 `settings.domains` 或为 `null`（“未分类”），禁止悬空 ID |
| `issues` | string[] | 规范化且去重后的多 Ticket 单号列表；创建子任务时自动合并父任务 Ticket，可逐个删除 |
| `todos` | string[] | 主视图直接展示的标签化快捷待办列表，去重保序，支持行内快添/快删 |
| `completed_todos` | string[] | `todos` 的有序子集，旧记录缺省视为空；删除待办时同步清理 |
| `pinned` | boolean | 置顶，旧记录缺省视为 false；今日关注为跨工作区派生视图，不写入 `bucket` |
| `bucket` | `active` \| `waiting` \| `backlog` | 所在工作区（Waiting/Backlog 视图会自动带出跨工作区的祖先父任务上下文） |
| `status` | `todo` \| `dev` \| `pr` \| `ci` \| `blocked` \| `done` | 置为 `done` 自动写 `completed_at`；移出 `done` 清空 `completed_at` |
| `branches` | `BranchItem[]` | 每项 `{ id, name, status, merged_at, regr_case }`；`status`: `pending`/`dev`/`pr`/`ci`/`blocked`/`merged`；`regr_case`: `na`/`todo`/`writing`/`pr`/`done` |
| `attachments` | `Attachment[]` | 每项 `{ id, filename, path, created_at }`，`path` 固定为 `data/assets/<filename>` |
| `created_at` / `updated_at` / `completed_at` | ISO-8601 本地时间戳 | 服务端自动维护，同时支持在详情抽屉手动回填修改 `created_at`、`completed_at` 与分支 `merged_at` |

## 5. 不可破坏的核心业务规则

1. **领域删除保护**：严禁级联删除任务；删除已被引用的领域时必须通过 `domain_migrations` 迁移或置 `null`（归入“未分类”）。
2. **多 Ticket 规范化与子任务继承**：`backend/models.py`（`normalize_issue_token`）与 `static/js/fields.js`（`normalizeIssueToken`）保持一致；子任务创建时自动关联父任务 Ticket，支持逐个删除且删空后不再幽灵复活。
3. **多级子任务树与删除策略**：支持任意深度嵌套；`DELETE /api/tasks/{id}` 支持 `children_action=delete`（整棵子树移入回收站）或 `detach`（直接子任务上移一层挂到原父节点下）。
4. **多分支与 Regr Case 联动**：分支切为 `merged` 自动写 `merged_at`（支持手动回填），撤销 `merged` 清空 `merged_at`；每个分支独立记录 `regr_case` 状态，全部分支合入时若仍有待补 Case 会额外提醒。
5. **Done 汇总多维度聚合与防重**：实时从 `tasks.json` 按 **周 / 月 / 年 / 自定义时间段** 计算，支持 **按领域 / 按状态 / 按长期项目** 分组展示与飞书兼容 Markdown 导出，同周期内任务完成与分支合入自动防重折叠。
6. **附件与路径穿越防护**：截图文件名包含精确时间戳与随机后缀；`GET /assets/{filename}` 严格校验 `SAFE_FILENAME_RE` 及目录边界。

## 6. REST API 契约速查

| 方法与路径 | 用途 | 关键说明 |
| --- | --- | --- |
| `GET /api/bootstrap` | 初始化拉取 | 返回 `{ settings, tasks, server_time }` |
| `POST /api/tasks` | 新建任务/子任务/阶段产出 | 规范化 `issues`/`branches`/`todos`，默认自动合并父任务 `issues` |
| `PATCH /api/tasks/{id}` | 更新任务字段 | 自动维护时间戳与防环校验，支持回填 `created_at`/`completed_at`/`merged_at` |
| `GET /api/trash` | 回收站列表 | 到期清理后返回批次摘要 |
| `POST /api/tasks/{id}/trash` | 移入回收站 | `children_action=delete` 连同子树，默认 `detach`，通过事务日志同步任务与回收站 |
| `POST /api/trash/{id}/restore` | 恢复批次 | 同编号冲突时不覆盖 |
| `DELETE /api/trash/{id}` | 永久删除 | 请求体需 `confirm: true`，仅清理不再被任务或回收站引用的附件 |
| `DELETE /api/tasks/{id}` | 移入回收站（兼容旧客户端） | 支持 `?children_action=delete\|detach`（默认 `detach` 上移一层） |
| `PUT /api/settings` | 保存系统设置 | 支持 `domain_migrations` 批量迁移并清理悬空 `domain_id` |
| `POST /api/tasks/{id}/attachments` | 上传截图 | 支持 JSON `data_url`/`base64` 或原始 `image/*` 二进制 |
| `DELETE /api/tasks/{id}/attachments/{att_id}` | 删除截图 | 移除引用并在无其他任务引用时删除本地图片 |
| `GET /assets/{filename}` | 图片预览 | 严格防路径穿越，返回图片流 |
| `GET /api/backup/history` | 备份历史 | 文件元数据、完整性、物理内容去重后的字节数和策略 |
| `POST /api/backup/local` | 恢复本地归档 | 提供归档 ID，确认时提交预览版本摘要与应急同意 |
| `POST /api/backup/manual`、`verify`、`policy`、`remove` | 管理备份 | 创建、完整性复查、调整策略和确认删除手动归档 |
| `GET /api/backup/scheduled` | 定时备份状态 | 三类最近写入时间和异常信息 |
| `GET /api/backup` | 下载备份 | ZIP 包含配置、任务和任务引用的图片 |
| `POST /api/backup/preview` | 校验备份 | `application/zip`，返回版本摘要及数量，无覆盖操作 |
| `POST /api/backup/restore` | 确认恢复 | 同一 ZIP 和 `X-Backup-Revision`，数据变化时返回 409 |
| `GET /api/plugins` | 获取插件清单 | 仅列出注册且清单兼容的内置插件 |
| `POST /api/slicer/session` | 创建切分会话 | 在 `data/tmp/slicer/` 新建独立目录；旧客户端的 `clear_previous` 不再删除其他会话 |
| `POST /api/slicer/session/{sid}/slice` | 上传无损 PNG 切片 | 校验 PNG 签名与补零文件名并原子落盘 |
| `POST /api/slicer/session/{sid}/copy-batch` | 批量写入文件剪贴板 | Windows 下通过 `CF_HDROP` 写入当前批文件路径列表 |
| `GET /api/slicer/session/{sid}/pdf` | 导出无损 PDF | 纯标准库一页一图无损 `FlateDecode` 封装，页面贴合像素尺寸 |
| `POST /api/maintenance/cleanup-assets` | 孤儿图片清理 | 清理 `data/assets/` 中未被任何任务引用的文件 |

## 7. 开发与修改规范

- **分层边界**：HTTP 路由与状态码处理放在 `backend/http_handler.py`，业务校验与状态流转放在 `backend/services.py`，纯数据规范化放在 `backend/models.py`，文件读写与锁控制放在 `backend/storage.py`。
- **并发与持久化**：任何读写 `settings.json` / `tasks.json` / `trash.json` 或操作 `data/assets/` 的逻辑都必须在 `with DATA_LOCK:` 内执行。
- **前端安全与样式**：所有拼接进 `innerHTML` 的用户字段必须经过 `escapeHtml()` 转义；新增样式复用 `static/style.css` CSS 变量并兼容 `dark-soft` 与 `light` 双主题。
- **Windows 兼容性**：`start.bat` 与 `sync.bat` 保持 CRLF 换行符，路径引用一律使用双引号包裹。

## 8. 内置工具插件（API v1）

- 插件目录为 `plugins/<id>/`，统一在 `backend/plugin_manager.py` 的 `BUILTINS` 显式注册。只加载随项目发布的可信代码，不扫描用户目录、不支持第三方热安装。插件运行在主程序进程和同源页面中，不是沙箱。
- `manifest.json` 包含 `id`、`name`、`api_version`、版本、说明和 `frontend` 的 `entry` / `template` / `style`。前端首次打开才加载 `/plugins/<id>/static/` 下的资源，CSS 在插件容器内限定选择器。失败只在该视图提示，不阻塞工作台。
- ES 模块导出 `createPlugin({ root, url, api, ui })`，返回 `mount`、`activate`、`deactivate`、`destroy`，可选 `paste(file)`、`key(event)`（返回 `true` 表示消费事件）。所有 DOM 查询限于 `root`，离开视图保留状态，销毁时撤销监听和释放大对象。主程序优先处理弹窗、任务抽屉和输入焦点，再转发给当前插件。
- 后端插件实现 `handle(request, relative_path, query)`，只处理自身 `/api/<id>/…` 路由，可实现 `cleanup()`。避免在模块导入时执行业务操作或读写核心数据。插件错误使用 `ServiceError`，核心任务、回收站、备份与恢复不经过插件处理。
- 长图临时输出不入备份。会话互不影响，按最后访问时间在启动和每小时清理闲置至少 24 小时的目录。前端只交付当前图和参数对应的完整结果。插件设置管理与第三方隔离不在 API v1 范围。
