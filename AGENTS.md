# AGENTS.md — DIDA 便签（Tauri 版）

单版本项目：`dida-tauri/`。Electron 版（dida-app）与 Obsidian 插件（obsidian-dida）已于 2026-11-11 删除，不要恢复、不要新建第二套。

## 构建顺序（错了必须重来）

1. 改 `src/renderer/*.ts` → `cd dida-tauri && npm run build`
2. **升 `dist/index.html` / `float.html` 里 `?v=N`**（WebView2 缓存旧 JS，不升 = 改动"不生效"）
3. `cd src-tauri && cargo build --release`（dist 嵌进 exe，必须最后编）
4. 版本号三处同步：`package.json` / `tauri.conf.json` / `Cargo.toml`；exe 命名 `DIDA-vX.Y.Z-windows-x64.exe` 放项目根

## 本机环境

> 以下为开发者本机环境示例，路径请按需修改；标准 rustup 安装（默认装在用户目录）可跳过下面的环境变量设置。

- Rust 在 `E:\rust\`，构建前必须：
  `export RUSTUP_HOME="/e/rust/rustup" CARGO_HOME="/e/rust/cargo" PATH="/e/rust/cargo/bin:$PATH"`
- 回归测试：`cd dida-tauri && npm test`（改任务语法/写保护必须全绿再交付）
- 排查"改动没生效"先 `tasklist | grep -i DIDA`——旧进程占着单实例锁，启动新版只会弹旧窗口

## WebView2 硬坑（实测）

- **HTML5 原生拖放不可用**：dragstart/dragover 正常，drop 不落盘。拖放一律用 mousedown 自绘 ghost（见 calendarView.ts `attachDrag`）
- 改浮层/弹窗必须检查事件冒泡；新面板要挂在与页签平级的位置（挂在隐藏页签里 = 不可见）

## 架构红线

- 数据模型 = 根目录下的普通 Markdown 文件，**文件即真相**，无数据库；frontmatter 只存 `color`/`opacity`
- 浮窗一便签一窗口，label = rel 路径哈希；落点优先级：自身记忆 > 上次关闭位置 > 屏幕靠右居中
- **浮窗只记相对路径、按当前根目录解析**：任何切换 data_root 的入口（`dir_choose_root`/`dir_set_root`）必须调 `float::close_all_floats`，否则跨文件夹串内容
- 写盘有 300ms 防抖；改任务行用 TaskIndexFs 的行级写保护，别整文件重写
- Tauri 同步命令跑在主线程：**创建窗口的命令必须 async**，否则 build() 死锁

## 协作约定

- 改代码前先理解需求并和用户确认，再动手
- 交付 exe 前：typecheck 过 + 回归测试全绿 + 版本号已升
- 细节看 `开发注意事项.md`（架构决策、调试技巧全在里面），历史记录看 `备忘录.md`
