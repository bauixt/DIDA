# DIDA 便签

> 本地优先的桌面便签 + 日历任务工具：置顶透明便签浮窗、Markdown 编辑、便签属性（创建/计划完成/状态）、可拖拽的日历视图。
> 数据就是普通 Markdown 文件，无数据库、无云端，与 Obsidian 完全兼容。

[![平台](https://img.shields.io/badge/platform-Windows-0078D6)](https://github.com)
[![后端](https://img.shields.io/badge/backend-Tauri%202%20%2B%20Rust-ffc131)](https://v2.tauri.app/)
[![前端](https://img.shields.io/badge/frontend-TypeScript%20%2B%20CodeMirror%206-3178c6)](https://codemirror.net/)

·![[attachment/Pasted image 20261221162058.png]]

![[attachment/Pasted image 20261221162350.png]]
## 功能特性

### 便签浮窗
- 无边框、透明、置顶的桌面便签，一张便签一个窗口，可随意拖动、缩放。
- 8 色预设色板 + 透明度调节（30%–100%），深色便签自动切换浅色文字。
- 记住每张便签的位置；改名即改文件名，所见即所得。
- 归档 / 恢复：便签移入 `_archive/` 收纳目录，列表底部折叠展示。

### Markdown 编辑器（CodeMirror 6，Obsidian 同款内核）
- 标题、有序/无序列表、分割线、粗体、删除线、高亮、文字颜色。
- 选中文字弹出样式条；分割线输入 `---` 即渲染成横线，光标在行内时显示原文便于编辑。
- 内联图片：支持粘贴截图、嵌入 `![[图片]]`，点击放大查看。

### 便签属性（时间标签）
- 每张便签带 **创建时间 / 计划完成时间（支持时间段）/ 任务状态（未开始·进行中·已完成·已放弃）**。
- 属性存于 frontmatter，**不写进正文**，正文始终干净。
- 新建便签默认状态为「进行中」；浮窗齿轮菜单可直接切换状态。

### 日历视图
- 月视图 + 周视图（24 小时时间轴、全天区、当前时间红线）。
- 便签按「计划完成时间」落到日历上，按清单（文件夹）着色。
- 快速新建、勾选完成、弹层编辑（标题/日期/时段/状态/正文）、鼠标拖拽改期/改时段。
- 「隐藏已完成」一键过滤已结束任务。

### 其他
- 可配置全局快捷键：一键显隐全部浮窗、一键新建便签（在任何应用里都能唤起）。
- 数据根目录可切换，自动记住最近使用的目录历史。
- 深 / 浅主题，默认跟随系统，也可手动锁定。

## 数据与存储

**文件即真相**：所有便签都是数据根目录下的普通 `.md` 文件，没有数据库、没有私有格式。

```markdown
---
created: 2026-12-21        # 创建时间
due: 2026-12-22            # 计划完成日期
time: 14:00-15:30          # 时间段（可选）
status: 进行中             # 任务状态
color: "#1c2733"           # 便签颜色
opacity: 80                # 透明度
---
这里是正文，纯 Markdown。
```

因为是纯文本 + frontmatter，你可以直接用 [Obsidian](https://obsidian.md/) 打开同一个文件夹，便签属性会以「笔记属性」面板的形式呈现，两边改动互通。

## 快速开始

### 直接使用（Windows）

前往 [Releases](../../releases) 下载最新的 `DIDA-vX.Y.Z-windows-x64.exe`，双击运行（绿色软件，无需安装）。

### 从源码构建

环境要求：[Node.js](https://nodejs.org/) ≥ 20、[Rust 工具链](https://www.rust-lang.org/tools/install)（rustup + cargo）、Windows（WebView2 运行时，Win10/11 自带）。

```bash
cd dida-tauri
npm install          # 安装前端依赖
npm run build        # 构建前端（esbuild 打包 → dist/）
cd src-tauri
cargo build --release   # 编译 Rust 后端并把 dist 嵌进 exe
```

产物：`dida-tauri/src-tauri/target/release/dida.exe`。

开发模式（热重载）：在 `dida-tauri/` 下执行 `npm run dev`。

## 项目结构

```
dida-tauri/
├── src/
│   ├── renderer/        # 前端：主窗口 / 浮窗 / 日历 / 编辑器内核
│   │   ├── floatEditor.ts   # CodeMirror 6 编辑器内核（渲染全走 decoration）
│   │   ├── calendarView.ts  # 日历视图（月/周、拖拽、弹层编辑）
│   │   ├── taskIndexFs.ts   # 任务索引器（扫描 md、行级写保护）
│   │   └── renderer.ts      # 主窗口（卡片流、设置、新建）
│   └── shared/          # 共享类型 / 任务语法解析 / 周视图布局
├── src-tauri/
│   └── src/             # Rust 后端：文件 / 浮窗 / 设置 / 命令
├── scripts/             # 回归测试（esbuild 打包后执行）
└── build.mjs            # 前端构建脚本
```

## 开发

```bash
cd dida-tauri
npm run typecheck    # TypeScript 类型检查
npm test             # 回归测试（任务语法 / 序列化 / 行级写保护 / 卡片正文等）
```

**构建顺序（错了要重来）**：改前端源码 → `npm run build` → 升 `dist/*.html` 里的 `?v=N`（WebView2 会缓存旧 JS）→ `cargo build --release`。

更多架构决策与踩坑记录见 `开发注意事项.md`，协作约定见 `AGENTS.md`。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面框架 | Tauri 2（Rust + WebView2） |
| 后端 | Rust |
| 前端 | TypeScript + esbuild（无重型框架，纯 DOM） |
| 编辑器 | CodeMirror 6 |
| 数据 | 本地 Markdown 文件 + YAML frontmatter |

## License

[MIT](./LICENSE) © 2026 巴诗雪


