# Work Tracker

<img src="static/icon.png" alt="Work Tracker 图标" width="56" height="56" />

面向研发的本地工作台：跟进任务、工单、多分支合入和回归用例，按周或月导出工作汇总。只需 Python 和浏览器，无需安装第三方依赖。

## 快速开始

需要 Python 3.10+。下载并解压源码，或用 Git 克隆：

```bash
git clone https://github.com/Buan99/work-tracker.git
cd work-tracker
```

Windows 双击 `start.bat`；也可以在项目目录运行 `python server.py --open-browser`。默认访问 `http://127.0.0.1:8765`，端口占用时以终端显示的地址为准。

## 核心功能

- **任务跟进**：今日关注、待办、跟进日期和截图，支持自定义工单链接。
- **研发与复盘**：跟踪分支合入和回归用例，按日期筛选并导出 Markdown 汇总。
- **数据保护**：30 天回收站，支持自动备份、ZIP 恢复和换机迁移。
- **长图工具**：将代码截图分段，导出 PNG 或 PDF。

任务、设置、截图和本地备份默认保存在 `data/`，请勿提交到公开仓库。

[使用指南](docs/USER_GUIDE.md) · [开发说明](AGENT.md) · [路线图](ROADMAP.md) · [Apache License 2.0](LICENSE)
