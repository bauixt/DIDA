/**
 * 便签置顶浮窗（F20/F21/F22/F23 桌面端）。
 * 通过 Electron @electron/remote 创建 frameless BrowserWindow，
 * setAlwaysOnTop 置顶于所有窗口之上；内容为单文件便签的即时编辑区。
 * 浮窗内直接用 Node fs 读写文件，Obsidian 的文件监视器会感知外部修改。
 * 非官方 API，失败时静默降级（Notice 提示）。
 */
import { App, TFile, Notice } from "obsidian";

export interface FloatBounds {
	x?: number;
	y?: number;
	width: number;
	height: number;
}

interface FloatEntry {
	win: unknown;
	path: string;
}

/** Electron BrowserWindow 的最小类型面（经 remote 拿到的对象无类型） */
interface ElectronLike {
	setAlwaysOnTop(on: boolean, level?: string): void;
	loadURL(url: string): Promise<void>;
	show(): void;
	focus(): void;
	hide(): void;
	isVisible(): boolean;
	close(): void;
	destroy(): void;
	getBounds(): FloatBounds;
	on(ev: string, cb: (arg?: unknown) => void): void;
}

const DEFAULT_BOUNDS: FloatBounds = { width: 300, height: 240 };

/** 便签预设色板（F20：≥6 色） */
const MEMO_PALETTE = [
	"#fff4b8", // 便签黄
	"#ffd6e0", // 粉
	"#d4f5d4", // 绿
	"#d6e9ff", // 蓝
	"#efe0ff", // 紫
	"#ffe2c9", // 橙
	"#e8e8e8", // 灰
	"#1c2733", // 深蓝灰
];

/** 便签默认外观（用户指定：深蓝灰 + 60% 透明度） */
export const DEFAULT_MEMO_COLOR = "#1c2733";
export const DEFAULT_MEMO_OPACITY = 60;

/** HTML 转义（浮窗内嵌内容用） */
function esc(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/** hex 颜色 → rgba 字符串 */
function hexToRgba(hex: string, alpha: number): string {
	const m = hex.replace("#", "");
	if (!/^[0-9a-fA-F]{6}$/.test(m)) return `rgba(255, 244, 179, ${alpha})`;
	const r = parseInt(m.slice(0, 2), 16);
	const g = parseInt(m.slice(2, 4), 16);
	const b = parseInt(m.slice(4, 6), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export class FloatManager {
	private app: App;
	private entries = new Map<string, FloatEntry>();
	private remote: unknown = null;
	private cascade = 0;
	/** 位置尺寸持久化回调（由插件提供，写入 settings） */
	getBounds: (path: string) => FloatBounds | undefined;
	setBounds: (path: string, b: FloatBounds) => void;
	getMemoFolder: () => string;

	constructor(app: App) {
		this.app = app;
	}

	/** 当前环境是否支持浮窗 */
	available(): boolean {
		return this.remoteInstance() !== null;
	}

	private remoteInstance(): {
		BrowserWindow: new (opts: Record<string, unknown>) => unknown;
	} | null {
		if (this.remote) return this.remote as never;
		const req = (window as unknown as { require?: NodeRequire }).require;
		if (!req) return null;
		try {
			this.remote = req("@electron/remote");
		} catch {
			try {
				const electron = req("electron") as { remote?: unknown };
				this.remote = electron.remote ?? null;
			} catch {
				this.remote = null;
			}
		}
		return (this.remote as never) || null;
	}

	/** 显示（或聚焦）某便签的浮窗 */
	async show(filePath: string): Promise<void> {
		const remote = this.remoteInstance();
		if (!remote) {
			new Notice("浮窗仅支持桌面端，且当前 Electron 环境受限");
			return;
		}
		const existed = this.entries.get(filePath);
		if (existed) {
			const win = existed.win as { show(): void; focus(): void };
			win.show();
			win.focus();
			return;
		}

		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) return;

		const { color, opacity, body } = await this.readMemo(file);
		const adapter = this.app.vault.adapter as {
			getBasePath?: () => string;
			getFullPath?: (p: string) => string;
			basePath?: string;
		};
		let absPath = "";
		try {
			const bp = adapter.getBasePath?.() || adapter.basePath || "";
			if (bp) absPath = `${bp}/${filePath}`;
		} catch (e) {
			console.error("[dida] getBasePath 抛异常:", e);
		}
		if (!absPath) {
			try {
				absPath = adapter.getFullPath?.(filePath) || "";
			} catch (e) {
				console.error("[dida] getFullPath 抛异常:", e);
			}
		}
		absPath = absPath.replace(/\\/g, "/");
		console.log(
			"[dida] absPath:", absPath,
			"| adapter 原型方法:", Object.getOwnPropertyNames(Object.getPrototypeOf(adapter)).join(",")
		);
		if (!absPath || !absPath.includes(":/")) {
			new Notice("无法获取 vault 绝对路径（v0.1.2），请把控制台 [dida] 日志发给开发者");
			return;
		}
		// 标题栏显示 = 文件名（去 .md），点击可直接改名（所见即所得）
		const displayTitle = filePath
			.slice(filePath.lastIndexOf("/") + 1)
			.replace(/\.md$/i, "");
		const win = await this.createWindow(filePath, color, opacity, body, displayTitle, absPath);
		if (!win) return;
		this.entries.set(filePath, { win, path: filePath });
	}

	/** 便签被重命名时迁移浮窗。
	 * 浮窗内自己发起的改名：窗口已完成 fs.rename 并把 __didaPath 更新为新路径，
	 * 此时只需把 entries 的键换过来，不销毁窗口（避免打断编辑/闪烁）。
	 * 外部发起的改名（列表右键等）：旧窗口内 fs 路径已固化，销毁重建。 */
	async migrateRename(oldPath: string, newPath: string): Promise<void> {
		const selfMigrated = async (entry: FloatEntry): Promise<boolean> => {
			try {
				const wc = (entry.win as {
					webContents?: { executeJavaScript(code: string): Promise<unknown> };
				}).webContents;
				if (!wc) return false;
				return (await wc.executeJavaScript("window.__didaPath || ''")) === newPath;
			} catch {
				return false;
			}
		};
		// 直接命中旧键，或（连续改名导致键滞后时）扫描全部浮窗
		const direct = this.entries.get(oldPath);
		if (direct && (await selfMigrated(direct))) {
			this.entries.delete(oldPath);
			this.entries.set(newPath, direct);
			return;
		}
		for (const [key, e] of [...this.entries]) {
			if (await selfMigrated(e)) {
				this.entries.delete(key);
				this.entries.set(newPath, e);
				return;
			}
		}
		if (!direct) return;
		(direct.win as { destroy(): void }).destroy();
		this.entries.delete(oldPath);
		await this.show(newPath);
	}

	/** 切换全部浮窗显示/隐藏（F22）。隐藏时无浮窗则打开最近一张便签 */
	async toggleAll(): Promise<void> {
		if (this.entries.size === 0) {
			const latest = await this.latestMemoPath();
			if (!latest) {
				new Notice("还没有便签，先用「新建便签」创建一张");
				return;
			}
			await this.show(latest);
			return;
		}
		let allVisible = true;
		for (const e of this.entries.values()) {
			const win = e.win as {
				isVisible(): boolean;
				show(): void;
				hide(): void;
			};
			if (!win.isVisible()) {
				win.show();
				allVisible = false;
			} else {
				win.hide();
			}
		}
		// 全部可见 → 全部隐藏；否则把隐藏的都拉出来
		if (allVisible) {
			for (const e of this.entries.values())
				(e.win as { hide(): void }).hide();
		}
	}

	closeAll(): void {
		for (const e of [...this.entries.values()]) {
			(e.win as { destroy(): void }).destroy();
		}
		this.entries.clear();
	}

	// ---------- 系统级全局快捷键（F22 增强） ----------

	private registeredAccelerator = "";
	/** 实际注册成功的后端名（诊断用） */
	private hotkeyBackend = "";
	/** 最近一次回调触发时间（诊断用：判断回调是否被调用） */
	private lastHotkeyTrigger = "";
	/** 回调强引用，防止 remote 代理被 GC */
	private hotkeyCallback: (() => void) | null = null;

	/**
	 * 所有可能拿到 globalShortcut 的途径，按优先级排列。
	 * 1) electron.remote（Electron 内置 legacy remote，Obsidian 全局热键插件的成熟路径）
	 * 2) @electron/remote 直取
	 * 3) @electron/remote 再 require('electron')
	 */
	private globalShortcutBackends(): Array<{
		name: string;
		gs: {
			register: (a: string, c: () => void) => boolean;
			unregister: (a: string) => void;
			isRegistered: (a: string) => boolean;
		};
	}> {
		const list: Array<{ name: string; gs: never }> = [];
		const w = window as unknown as { require?: NodeRequire };
		try {
			const electron = w.require?.("electron") as {
				remote?: { globalShortcut?: unknown };
			} | null;
			if (electron?.remote?.globalShortcut) {
				list.push({ name: "electron.remote", gs: electron.remote.globalShortcut as never });
			}
		} catch (e) {
			console.error("[dida] window.require('electron') 失败", e);
		}
		const remote = this.remoteInstance() as unknown as {
			globalShortcut?: unknown;
			require?: (m: string) => { globalShortcut?: unknown };
		} | null;
		if (remote?.globalShortcut) {
			list.push({ name: "@electron/remote", gs: remote.globalShortcut as never });
		}
		try {
			const gs = remote?.require?.("electron")?.globalShortcut;
			if (gs) list.push({ name: "@electron/remote>electron", gs: gs as never });
		} catch (e) {
			console.error("[dida] remote.require('electron') 失败", e);
		}
		return list;
	}

	/**
	 * 注册系统级快捷键（任何应用聚焦时按下都生效）。
	 * 依次尝试各后端，直到有一个注册成功。
	 * 加速器为空串 = 注销并禁用。返回 null 成功，否则返回失败原因。
	 */
	async registerGlobalHotkey(accelerator: string): Promise<string | null> {
		// 先注销旧的
		await this.unregisterGlobalHotkey();
		if (!accelerator) return null;

		const backends = this.globalShortcutBackends();
		if (backends.length === 0) {
			return "当前 Electron 环境拿不到 globalShortcut 模块（@electron/remote 受限）";
		}
		this.hotkeyCallback = () => {
			this.lastHotkeyTrigger = new Date().toLocaleTimeString();
			console.log("[dida] 全局快捷键触发", this.lastHotkeyTrigger);
			void this.toggleAll().catch((e: unknown) => {
				console.error("[dida] 全局快捷键切换浮窗失败", e);
			});
		};
		let lastErr = "register 返回 false（被其他软件占用？）";
		for (const b of backends) {
			try {
				if (b.gs.register(accelerator, this.hotkeyCallback)) {
					this.registeredAccelerator = accelerator;
					this.hotkeyBackend = b.name;
					console.log(`[dida] 全局快捷键已注册（后端 ${b.name}）:`, accelerator);
					return null;
				}
			} catch (e) {
				lastErr = e instanceof Error ? e.message : String(e);
				console.error(`[dida] 后端 ${b.name} 注册异常`, e);
			}
		}
		this.hotkeyCallback = null;
		return `快捷键 ${accelerator} 注册失败：${lastErr}，请换一个键（设置里改）`;
	}

	async unregisterGlobalHotkey(): Promise<void> {
		if (!this.registeredAccelerator) return;
		for (const b of this.globalShortcutBackends()) {
			try {
				b.gs.unregister(this.registeredAccelerator);
			} catch (e) {
				console.error("[dida] 全局快捷键注销失败", e);
			}
		}
		this.registeredAccelerator = "";
		this.hotkeyBackend = "";
	}

	/** 诊断信息：模块可用性 + 注册后端 + 注册状态 + 最近触发时间 */
	diagnoseHotkey(accelerator: string): {
		moduleAvailable: boolean;
		registered: boolean;
		backend: string;
		lastTrigger: string;
	} {
		const backends = this.globalShortcutBackends();
		let registered = false;
		if (accelerator) {
			for (const b of backends) {
				try {
					if (b.gs.isRegistered(accelerator)) {
						registered = true;
						break;
					}
				} catch (e) {
					console.error("[dida] isRegistered 查询失败", e);
				}
			}
		}
		return {
			moduleAvailable: backends.length > 0,
			registered,
			backend: this.hotkeyBackend || "（未注册）",
			lastTrigger: this.lastHotkeyTrigger || "（从未触发）",
		};
	}

	private async latestMemoPath(): Promise<string | null> {
		const folder = this.getMemoFolder();
		const files = this.app.vault
			.getMarkdownFiles()
			.filter((f) => f.path.startsWith(folder + "/"))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
		return files[0]?.path ?? null;
	}

	/** 读取便签 frontmatter 外观 + 正文 */
	private async readMemo(file: TFile): Promise<{
		color: string;
		opacity: number;
		body: string;
	}> {
		const content = await this.app.vault.cachedRead(file);
		const lines = content.split("\n");
		let color = DEFAULT_MEMO_COLOR;
		let opacity = DEFAULT_MEMO_OPACITY;
		let bodyStart = 0;
		if (lines[0]?.trim() === "---") {
			const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
			if (end > 0) {
				bodyStart = end + 1;
				for (let i = 1; i < end; i++) {
					const m = lines[i].match(/^(color|opacity):\s*(.+)$/);
					if (!m) continue;
					if (m[1] === "color") {
						const c = m[2].trim().replace(/^["']|["']$/g, "");
						if (c) color = c; // frontmatter 里 color 为空 → 用默认黑
					} else opacity = Math.max(30, Math.min(100, parseInt(m[2], 10) || DEFAULT_MEMO_OPACITY));
				}
			}
		}
		return { color, opacity, body: lines.slice(bodyStart).join("\n") };
	}

	private async createWindow(
		filePath: string,
		color: string,
		opacity: number,
		body: string,
		displayTitle: string,
		absPath: string
	): Promise<unknown> {
		const remote = this.remoteInstance()!;
		const saved = this.getBounds(filePath);
		const base = saved ?? DEFAULT_BOUNDS;
		// 无保存位置时级联偏移，避免重叠
		const x = base.x ?? 120 + (this.cascade % 6) * 28;
		const y = base.y ?? 120 + (this.cascade % 6) * 28;
		this.cascade++;

		const html = this.buildHtml(color, opacity, esc(body), displayTitle, absPath, filePath);

		const BrowserWindow = remote.BrowserWindow;
		let win: ElectronLike;
		try {
			win = new BrowserWindow({
				width: base.width,
				height: base.height,
				x,
				y,
				frame: false,
				// 始终透明窗口：透明度滑杆调整 CSS alpha 才能实时生效
				transparent: true,
				alwaysOnTop: true,
				fullscreenable: false,
				maximizable: false,
				webPreferences: {
					nodeIntegration: true,
					contextIsolation: false,
				},
			}) as ElectronLike;
		} catch (e) {
			console.error("[dida] 创建浮窗失败", e);
			new Notice("创建便签浮窗失败，详见开发者控制台");
			return null;
		}

		win.setAlwaysOnTop(true, "screen-saver");
		win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

		// 关闭时保存位置尺寸
		win.on("closed", () => {
			this.entries.delete(filePath);
		});
		win.on("close", () => {
			const b = (win as unknown as { getBounds(): FloatBounds }).getBounds();
			this.setBounds(filePath, b);
		});

		// 浮窗 → 文件：浮窗内直接用 fs 写盘，Obsidian 文件监视器自动感知同步
		return win;
	}

	/** 浮窗内嵌页面：无边框、可拖动、即时写盘。
	 * 脚本逐段防御：任一 require 失败不阻断其余功能，错误显示在标题栏。 */
	private buildHtml(
		color: string,
		opacity: number,
		escapedBody: string,
		title: string,
		absPath: string,
		vaultPath: string
	): string {
		const bg = color
			? hexToRgba(color, opacity / 100)
			: `rgba(255, 244, 179, ${opacity / 100})`;
		const paletteJson = JSON.stringify(MEMO_PALETTE);
		return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }
  /* 细滚动条：仅一根 4px 细柱，无轨道无箭头；静止时隐藏，悬停/滚动时浮现 */
  ::-webkit-scrollbar { width: 4px; height: 4px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: transparent; border-radius: 2px; }
  #editor:hover::-webkit-scrollbar-thumb,
  #editor.scrolling::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, 0.45); }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
  ::-webkit-scrollbar-corner { background: transparent; }
  /* 背景/圆角挂在内层容器：body 背景会传染给整个视口画布，圆角裁不掉（直角残影的根因） */
  #app {
    background: ${bg};
    border-radius: 20px;
    overflow: hidden;
    height: 100%;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  /* 收起态：只剩标题条，圆角相应变小避免裁切怪异 */
  #app.collapsed { border-radius: 12px; }
  #app.collapsed ~ #bubble { display: none !important; }
  #bar {
    height: 30px; display: flex; align-items: center;
    padding: 0 8px; cursor: move; user-select: none;
    -webkit-app-region: drag; font-size: 12px; color: rgba(0,0,0,0.55);
  }
  #bar .spacer { flex: 1; }
  /* 标题 = 文件名，单击进入改名（no-drag 才能收到点击）；拖动请按住标题两侧空白 */
  /* 标题字号 = 正文(13px) + 2 */
  #memotitle {
    -webkit-app-region: no-drag; cursor: text;
    padding: 1px 5px; border-radius: 4px; font-size: 15px;
    max-width: 62%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  #memotitle:hover { background: rgba(128, 128, 128, 0.18); }
  #renameinput {
    -webkit-app-region: no-drag; font-size: 12px; font-family: inherit;
    border: 1px solid rgba(100, 100, 100, 0.5); border-radius: 4px;
    padding: 1px 4px; outline: none; background: rgba(255, 255, 255, 0.92);
    color: #222; width: 150px; box-sizing: border-box;
  }
  #tools {
    display: none; position: absolute; top: 30px; right: 6px; z-index: 10;
    background: rgba(255,255,255,0.97); border: 1px solid rgba(0,0,0,0.15);
    border-radius: 8px; padding: 8px 10px; box-shadow: 0 3px 12px rgba(0,0,0,0.25);
    flex-direction: column; gap: 8px; width: 168px;
  }
  #tools.open { display: flex; }
  #tools .row { display: flex; flex-wrap: wrap; gap: 5px; }
  #tools .swatch {
    width: 22px; height: 22px; border-radius: 50%; cursor: pointer;
    border: 2px solid transparent;
  }
  #tools .swatch.active { border-color: #333; }
  #tools .oprow { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #444; }
  #tools input[type="range"] { flex: 1; }
  #tools .lbl { font-size: 11px; color: #666; margin-bottom: -4px; }
  #close { font-size: 16px; }
  #viewtoggle:hover, #gear:hover, #close:hover, #minimize:hover { background: rgba(0,0,0,0.12); }
  #err {
    display: none; background: #c0392b; color: #fff;
    font-size: 11px; padding: 3px 8px; word-break: break-all;
  }
  /* 编辑区：contenteditable 富文本（文字=纯文本节点，图片=内联元素） */
  #editor {
    flex: 1; overflow-y: auto; outline: none;
    background: transparent; padding: 8px 10px; box-sizing: border-box;
    font-size: 13px; line-height: 1.6; color: rgba(0,0,0,0.85);
    font-family: inherit;
    white-space: pre-wrap; word-break: break-word; user-select: text;
  }
  #editor:focus { outline: none; }
  #editor img.inimg {
    max-width: 100%; max-height: 220px; display: block;
    margin: 4px 0; border-radius: 6px; cursor: zoom-in;
    box-shadow: 0 1px 4px rgba(0,0,0,0.2);
  }
  #editor .imgmiss { color: #c0392b; font-size: 12px; }
  /* 高亮是浅黄底，文字必须深色，否则深色便签上白字+黄底看不清 */
  #editor mark,
  #editor span[style*="background-color"] {
    color: #2b2b2b; border-radius: 2px; padding: 0 1px;
  }
  /* 点击内联图片放大查看 */
  #lightbox {
    display: none; position: fixed; inset: 0; z-index: 20;
    background: rgba(0,0,0,0.75); cursor: zoom-out;
    align-items: center; justify-content: center;
  }
  #lightbox img { max-width: 92%; max-height: 92%; border-radius: 6px; }
  /* 选中文字弹出的样式气泡（加粗/删除线/高亮/颜色） */
  #bubble {
    display: none; position: fixed; z-index: 15;
    background: rgba(255,255,255,0.98); border: 1px solid rgba(0,0,0,0.15);
    border-radius: 8px; padding: 3px 5px; gap: 3px; align-items: center;
    box-shadow: 0 3px 12px rgba(0,0,0,0.25);
  }
  #bubble.open { display: flex; }
  #bubble button {
    border: none; background: none; cursor: pointer; font-size: 12px;
    min-width: 22px; height: 22px; border-radius: 4px; color: #333; padding: 0 3px;
  }
  #bubble button:hover { background: rgba(0,0,0,0.08); }
  #bubble .bsep { width: 1px; height: 14px; background: rgba(0,0,0,0.15); margin: 0 2px; }
  #bubble .bdot {
    width: 14px !important; height: 14px !important; min-width: 14px !important;
    border-radius: 50% !important; padding: 0 !important;
    border: 1px solid rgba(0,0,0,0.2) !important;
  }
  #gear, #close, #minimize {
    -webkit-app-region: no-drag; border: none; background: none;
    font-size: 14px; cursor: pointer; color: rgba(0,0,0,0.5);
    width: 24px; height: 24px; border-radius: 4px; line-height: 1;
  }
  #minimize { font-size: 13px; font-weight: 600; }
</style>
</head>
<body>
  <div id="app">
  <div id="bar"><span id="memotitle" title="点击修改便签名（=文件名）">${esc(title)}</span><span class="spacer"></span>
    <button id="minimize" title="收起/展开">—</button>
    <button id="gear" title="颜色与透明度">⚙</button>
    <button id="close" title="关闭">×</button></div>
  <div id="err"></div>
  <div id="tools">
    <div class="lbl">颜色</div>
    <div class="row" id="palette"></div>
    <div class="lbl">透明度 <span id="opval">${opacity}%</span></div>
    <div class="oprow"><input type="range" id="opacity" min="30" max="100" step="5" value="${opacity}"></div>
  </div>
  <div id="editor" contenteditable="true" spellcheck="false"></div>
  <div id="bubble">
    <button data-cmd="bold" title="加粗"><b>B</b></button>
    <button data-cmd="strike" title="删除线"><s>S</s></button>
    <button data-cmd="mark" title="高亮">==</button>
    <span class="bsep"></span>
    <button class="bdot" data-color="#e74c3c" style="background:#e74c3c" title="红色"></button>
    <button class="bdot" data-color="#e67e22" style="background:#e67e22" title="橙色"></button>
    <button class="bdot" data-color="#27ae60" style="background:#27ae60" title="绿色"></button>
    <button class="bdot" data-color="#3498db" style="background:#3498db" title="蓝色"></button>
    <button class="bdot" data-color="#9b59b6" style="background:#9b59b6" title="紫色"></button>
    <span class="bsep"></span>
    <button data-cmd="clear" title="清除样式">✕</button>
  </div>
  <div id="lightbox"><img id="lightboximg" src=""></div>
  </div>
<script>
  // 错误直显：浮窗无 DevTools，把异常显示在标题下方红色条
  function showErr(msg) {
    var el = document.getElementById("err");
    el.style.display = "block";
    el.textContent = "[浮窗错误] " + msg;
    console.error(msg);
  }
  window.onerror = function (msg, src, line) {
    showErr(String(msg) + " (line " + line + ")");
    return false;
  };

  var fs = null, win = null;
  try { fs = require("fs"); } catch (e) { showErr("fs 不可用: " + e.message); }
  try {
    win = require("@electron/remote").getCurrentWindow();
  } catch (e) {
    try { win = require("electron").remote && require("electron").remote.getCurrentWindow(); }
    catch (e2) { /* 下方 close 用 window.close() 兜底 */ }
  }

  var path = ${JSON.stringify(absPath)};
  // vault 相对路径：Obsidian 侧用它识别"浮窗自己改名"（__didaPath 与新路径一致则跳过重建）
  var vaultPath = ${JSON.stringify(vaultPath)};
  window.__didaPath = vaultPath;
  var editor = document.getElementById("editor");
  var saveTimer = null;
  var lastSaved = "";

  function extractBody(raw) {
    var lines = raw.split("\\n");
    if (lines[0] && lines[0].trim() === "---") {
      var end = lines.findIndex(function (l, i) { return i > 0 && l.trim() === "---"; });
      if (end > 0) return lines.slice(end + 1).join("\\n");
    }
    return raw;
  }

  if (fs) {
    // 统一换行符：外部编辑器可能写入 CRLF，残留 CR 会扰乱解析与渲染
    lastSaved = fs.existsSync(path) ? fs.readFileSync(path, "utf8").replace(/\\r\\n/g, "\\n") : "";

    // ---------- frontmatter 字段读写（color/opacity + 正文） ----------

    function parseFrontmatter(raw) {
      var lines = raw.split("\\n");
      if (!lines[0] || lines[0].trim() !== "---") return { fm: {}, fmEnd: -1, lines: lines };
      var end = lines.findIndex(function (l, i) { return i > 0 && l.trim() === "---"; });
      if (end < 0) return { fm: {}, fmEnd: -1, lines: lines };
      var fm = {};
      for (var i = 1; i < end; i++) {
        var m = lines[i].match(/^(\\w+):\\s*(.*)$/);
        if (m) fm[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
      }
      return { fm: fm, fmEnd: end, lines: lines };
    }

    function buildFrontmatter(fm) {
      var out = ["---"];
      for (var k in fm) if (fm[k] !== "" && fm[k] !== undefined) out.push(k + ": " + fm[k]);
      out.push("---");
      return out.join("\\n");
    }

    function save() {
      try {
        var raw = fs.existsSync(path) ? fs.readFileSync(path, "utf8").replace(/\\r\\n/g, "\\n") : "";
        var p = parseFrontmatter(raw);
        var body = serializeEditor();
        var out;
        if (p.fmEnd > 0) out = p.lines.slice(0, p.fmEnd + 1).join("\\n") + "\\n" + body;
        else out = body;
        lastSaved = out;
        fs.writeFileSync(path, out);
      } catch (e) { showErr("保存失败: " + e.message + " | path=" + path); }
    }

    // ---------- 外观设置（F20/F21）：写回 frontmatter 并实时改底色 ----------

    function isDark(hex) {
      var m = String(hex).replace("#", "");
      if (!/^[0-9a-fA-F]{6}$/.test(m)) return false;
      var r = parseInt(m.slice(0, 2), 16), g = parseInt(m.slice(2, 4), 16), b = parseInt(m.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) < 140;
    }

    function applyLook(color, opacityPct) {
      var dark = isDark(color);
      document.getElementById("app").style.background = color
        ? hexToRgba(color, opacityPct / 100)
        : "rgba(255,244,179," + opacityPct / 100 + ")";
      // 深色底自动切换浅色文字（0.8 透明度，避免纯白刺眼）
      var textMain = dark ? "rgba(255,255,255,0.8)" : "rgba(0,0,0,0.85)";
      var textSub = dark ? "rgba(255,255,255,0.6)" : "rgba(0,0,0,0.55)";
      document.getElementById("editor").style.color = textMain;
      document.getElementById("bar").style.color = textSub;
      var hoverBg = dark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.12)";
      ["gear", "close", "minimize"].forEach(function (id) {
        var btn = document.getElementById(id);
        if (!btn) return;
        btn.style.color = textSub;
        btn.onmouseenter = function () { btn.style.background = hoverBg; };
        btn.onmouseleave = function () { btn.style.background = "none"; };
      });
      // 工具条始终白底，不随底色变化
    }

    function saveLook(color, opacityPct) {
      try {
        var raw = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
        var p = parseFrontmatter(raw);
        var fm = p.fm;
        fm.color = color || "";
        fm.opacity = String(opacityPct);
        var body = p.fmEnd > 0 ? p.lines.slice(p.fmEnd + 1).join("\\n") : raw;
        var out = buildFrontmatter(fm) + "\\n" + body;
        lastSaved = out;
        fs.writeFileSync(path, out);
      } catch (e) { showErr("外观保存失败: " + e.message); }
    }

    function hexToRgba(hex, alpha) {
      var m = String(hex).replace("#", "");
      if (!/^[0-9a-fA-F]{6}$/.test(m)) return "rgba(255,244,179," + alpha + ")";
      return "rgba(" + parseInt(m.slice(0, 2), 16) + "," + parseInt(m.slice(2, 4), 16) + "," + parseInt(m.slice(4, 6), 16) + "," + alpha + ")";
    }

    // 工具条展开/收起
    var tools = document.getElementById("tools");
    document.getElementById("gear").addEventListener("click", function () {
      tools.classList.toggle("open");
    });

    // 色板
    var palette = document.getElementById("palette");
    var PALETTE = ${paletteJson};
    var currentColor = ${JSON.stringify(color)};
    var currentOpacity = ${opacity};
    PALETTE.forEach(function (c) {
      var sw = document.createElement("div");
      sw.className = "swatch" + (c === currentColor ? " active" : "");
      sw.style.background = c;
      sw.title = c;
      sw.addEventListener("click", function () {
        currentColor = c;
        palette.querySelectorAll(".swatch").forEach(function (s) { s.classList.remove("active"); });
        sw.classList.add("active");
        applyLook(currentColor, currentOpacity);
        saveLook(currentColor, currentOpacity);
      });
      palette.appendChild(sw);
    });

    // 透明度滑杆（30–100，步进 5）
    var opInput = document.getElementById("opacity");
    var opVal = document.getElementById("opval");
    opInput.addEventListener("input", function () {
      currentOpacity = parseInt(opInput.value, 10);
      opVal.textContent = currentOpacity + "%";
      applyLook(currentColor, currentOpacity);
    });
    opInput.addEventListener("change", function () {
      saveLook(currentColor, currentOpacity);
    });

    // 初次打开即按 frontmatter 应用外观（含深色底文字切换）
    applyLook(currentColor, currentOpacity);

    editor.addEventListener("input", function () {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 300);
    });

    // ---------- 图片粘贴：存入 vault 附件目录 + 插入嵌入链接 ----------

    function stamp() {
      var d = new Date();
      function p(n) { return String(n).padStart(2, "0"); }
      return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + "-" + d.getMilliseconds();
    }

    editor.addEventListener("paste", function (e) {
      try {
        var items = (e.clipboardData || {}).items;
        var imgItem = null;
        if (items) {
          for (var i = 0; i < items.length; i++) {
            if (items[i].type && items[i].type.indexOf("image/") === 0) { imgItem = items[i]; break; }
          }
        }
        if (!imgItem) {
          // 纯文本粘贴：强制走 insertText，避免外部富文本 HTML 混入 DOM
          var text = (e.clipboardData || {}).getData ? e.clipboardData.getData("text/plain") : "";
          if (text) {
            e.preventDefault();
            document.execCommand("insertText", false, text);
          }
          return;
        }
        e.preventDefault();
        var file = imgItem.getAsFile();
        if (!file) { showErr("剪贴板图片读取失败"); return; }
        var ext = (imgItem.type.split("/")[1] || "png").replace("jpeg", "jpg");
        var memoDir0 = path.slice(0, path.lastIndexOf("/")); // 便签所在目录
        var attachDir = memoDir0 + "/attachments";
        if (!fs.existsSync(attachDir)) fs.mkdirSync(attachDir, { recursive: true });
        // 文件名只生成一次，保证写盘文件与嵌入链接一致
        var imgName = "便签图片-" + stamp() + "." + ext;
        // Uint8Array 写盘：不依赖 Node Buffer 全局
        file.arrayBuffer().then(function (ab) {
          var imgPath = attachDir + "/" + imgName;
          fs.writeFileSync(imgPath, new Uint8Array(ab));
          insertImageElement(imgName, imgPath);
          save();
        }).catch(function (err) {
          showErr("图片写盘失败: " + (err && err.message ? err.message : err));
        });
      } catch (err) {
        showErr("图片粘贴失败: " + (err && err.message ? err.message : err));
      }
    });

    // ---------- 内联图片引擎：文字为文本节点，图片为内联 <img> 元素 ----------

    var imgCache = {}; // 文件名 → dataURL，避免重复读盘
    var lightbox = document.getElementById("lightbox");
    var lightboximg = document.getElementById("lightboximg");

    lightbox.addEventListener("click", function () {
      lightbox.style.display = "none";
      lightboximg.src = "";
    });

    function findImageFile(name) {
      var memoDir = path.slice(0, path.lastIndexOf("/"));
      var candidates = [
        memoDir + "/attachments/" + name,
        memoDir + "/" + name,
      ];
      for (var i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) return candidates[i];
      }
      return null;
    }

    function readAsDataURL(p) {
      if (imgCache[p]) return imgCache[p];
      var data = fs.readFileSync(p);
      var b64 = data.toString("base64");
      var m = p.toLowerCase().match(/\\.(png|jpe?g|gif|webp|bmp|svg)$/);
      var ext = m ? m[1] : "png";
      if (ext === "jpg") ext = "jpeg";
      if (ext === "svg") ext = "svg+xml";
      var url = "data:image/" + ext + ";base64," + b64;
      imgCache[p] = url;
      return url;
    }

    function makeImgElement(name, dataURL) {
      var img = document.createElement("img");
      img.className = "inimg";
      img.src = dataURL;
      img.dataset.name = name;
      img.addEventListener("click", function () {
        lightboximg.src = dataURL;
        lightbox.style.display = "flex";
      });
      return img;
    }

    // 在光标处插入图片元素（粘贴用）；insertHTML 可进原生撤销栈
    function insertImageElement(name, imgPath) {
      try {
        var url = readAsDataURL(imgPath);
        var html = '<img class="inimg" data-name="' + name + '" src="' + url + '">';
        editor.focus();
        if (!document.execCommand("insertHTML", false, html)) {
          // execCommand 失败时降级为 Range 插入
          var sel = window.getSelection();
          if (sel && sel.rangeCount > 0) {
            var r = sel.getRangeAt(0);
            r.deleteContents();
            r.insertNode(makeImgElement(name, url));
          }
        }
        save();
      } catch (e) { showErr("图片插入失败: " + e.message); }
    }

    // DOM → Markdown 序列化：
    // 文本原样；IMG → ![[name]]；B/STRONG→** **；S/STRIKE/DEL→~~ ~~；MARK/背景色SPAN→== ==；
    // 带颜色的 SPAN/FONT → <span style="color:..">；DIV/P 等块级容器前后补换行
    function rgbToHex(c) {
      var m = String(c).match(/rgb\\((\\d+),\\s*(\\d+),\\s*(\\d+)\\)/);
      if (!m) return c;
      return "#" + [m[1], m[2], m[3]]
        .map(function (n) { return ("0" + (+n).toString(16)).slice(-2); })
        .join("");
    }
    function serializeEditor() {
      function ser(node) {
        if (node.nodeType === 3) return node.nodeValue || "";
        if (node.nodeType !== 1) return "";
        var tag = node.nodeName;
        if (tag === "BR") return "\\n";
        if (tag === "IMG") {
          return "![" + "[" + (node.dataset.name || node.getAttribute("data-name") || "") + "]]";
        }
        var inner = "";
        for (var i = 0; i < node.childNodes.length; i++) inner += ser(node.childNodes[i]);
        if (node === editor) return inner;
        if (tag === "B" || tag === "STRONG") return inner ? "**" + inner + "**" : "";
        if (tag === "S" || tag === "STRIKE" || tag === "DEL") return inner ? "~~" + inner + "~~" : "";
        if (tag === "MARK") return inner ? "==" + inner + "==" : "";
        if (tag === "SPAN" || tag === "FONT") {
          if (!inner) return "";
          // styleWithCSS 模式下 bold/strikeThrough 也产 SPAN：按 CSS 属性识别
          var st = node.style || {};
          var fw = String(st.fontWeight || "");
          var td = String(st.textDecoration || "") + " " + String(st.textDecorationLine || "");
          var isBold = fw === "bold" || parseInt(fw, 10) >= 600;
          var isStrike = td.indexOf("line-through") >= 0;
          var color = st.color
            ? rgbToHex(st.color)
            : (node.getAttribute("color") || "");
          var out2 = inner;
          if (isStrike) out2 = "~~" + out2 + "~~";
          if (isBold) out2 = "**" + out2 + "**";
          if (color) out2 = '<span style="color:' + color + '">' + out2 + "</span>";
          else if (st.backgroundColor) out2 = "==" + out2 + "==";
          return out2;
        }
        // 其余块级容器：前后补换行（规范化会折叠多余换行）
        return "\\n" + inner + "\\n";
      }
      return ser(editor)
        .replace(/\\n{3,}/g, "\\n\\n")
        .replace(/^\\n+/, "")
        .trimEnd();
    }

    // Markdown 内联语法 → DOM：图片/加粗/删除线/高亮/文字颜色。
    // 全文一次解析（样式符号可跨行——用户常选中多行文字加样式），递归支持嵌套。
    // 换行直接留在文本节点里，由 #editor 的 white-space:pre-wrap 渲染成换行。
    function appendInline(parent, text) {
      var RE = /(!\\[\\[[^\\]]+\\]\\])|(\\*\\*([\\s\\S]+?)\\*\\*)|(~~([\\s\\S]+?)~~)|(==([\\s\\S]+?)==)|(<span style="color:([^"]+)">([\\s\\S]*?)<\\/span>)/;
      var rest = text;
      while (rest) {
        var m = rest.match(RE);
        if (!m) { parent.appendChild(document.createTextNode(rest)); return; }
        if (m.index > 0) parent.appendChild(document.createTextNode(rest.slice(0, m.index)));
        if (m[1] !== undefined) {
          // ![[name]] → 内联图片（读图失败降级为占位文本）
          var name = m[1].slice(3, -2).trim();
          var fp = findImageFile(name);
          if (fp) {
            try { parent.appendChild(makeImgElement(name, readAsDataURL(fp))); rest = rest.slice(m.index + m[0].length); continue; }
            catch (e) { /* 降级为文本 */ }
          }
          var miss = document.createElement("span");
          miss.className = "imgmiss";
          miss.textContent = "[未找到图片: " + name + "]";
          parent.appendChild(miss);
        } else if (m[2] !== undefined) { var b = document.createElement("b"); appendInline(b, m[3]); parent.appendChild(b); }
        else if (m[4] !== undefined) { var s = document.createElement("s"); appendInline(s, m[5]); parent.appendChild(s); }
        else if (m[6] !== undefined) { var k = document.createElement("mark"); appendInline(k, m[7]); parent.appendChild(k); }
        else { var c = document.createElement("span"); c.style.color = m[9]; appendInline(c, m[10]); parent.appendChild(c); }
        rest = rest.slice(m.index + m[0].length);
      }
    }

    // Markdown → DOM：全文一次性解析（图片/内联样式/换行）
    function buildEditorDom(body) {
      editor.textContent = "";
      appendInline(editor, body);
    }

    // 回车：统一插 BR 换行，避免浏览器生成 DIV 块污染 DOM（序列化兼容两者，但 BR 更干净）
    editor.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        document.execCommand("insertLineBreak");
      }
    });

    // 细滚动条自动隐藏：滚动时浮现，停手 700ms 后隐去
    var scrollTimer = null;
    editor.addEventListener("scroll", function () {
      editor.classList.add("scrolling");
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(function () { editor.classList.remove("scrolling"); }, 700);
    });

    // ---------- 选中文字弹出样式气泡（加粗/删除线/高亮/文字颜色） ----------
    try { document.execCommand("styleWithCSS", false, true); } catch (e) { /* 忽略 */ }
    var bubble = document.getElementById("bubble");
    function hideBubble() { bubble.classList.remove("open"); }
    function updateBubble() {
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) { hideBubble(); return; }
      var range = sel.getRangeAt(0);
      if (!editor.contains(range.commonAncestorContainer)) { hideBubble(); return; }
      var rect = range.getBoundingClientRect();
      bubble.classList.add("open");
      var bw = bubble.offsetWidth;
      var left = Math.max(4, Math.min(rect.left + rect.width / 2 - bw / 2, window.innerWidth - bw - 4));
      var top = rect.top - 38;
      if (top < 34) top = rect.bottom + 8; // 上方贴标题栏时改放文字下方
      bubble.style.left = left + "px";
      bubble.style.top = top + "px";
    }
    document.addEventListener("selectionchange", updateBubble);
    editor.addEventListener("scroll", hideBubble);
    // mousedown 拦截默认行为：点按钮不丢选区
    bubble.addEventListener("mousedown", function (e) { e.preventDefault(); });
    // 清除样式：removeFormat 去掉粗体/删除线/颜色，但它不处理 <mark> 和背景色 span，需手动解包
    function clearFormat() {
      var sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      var range = sel.getRangeAt(0);
      // 先记下选区内的高亮元素（removeFormat 后选区可能变化）
      var targets = [];
      var all = editor.querySelectorAll("mark, span");
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var isMark = el.nodeName === "MARK";
        var hasBg = !!(el.style && el.style.backgroundColor);
        if ((isMark || hasBg) && range.intersectsNode(el)) targets.push(el);
      }
      document.execCommand("removeFormat");
      targets.forEach(function (el) {
        var parent = el.parentNode;
        if (!parent) return;
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
      });
    }
    Array.prototype.forEach.call(bubble.querySelectorAll("button"), function (btn) {
      btn.addEventListener("click", function () {
        var cmd = btn.getAttribute("data-cmd");
        var color = btn.getAttribute("data-color");
        try {
          if (cmd === "bold") document.execCommand("bold");
          else if (cmd === "strike") document.execCommand("strikeThrough");
          else if (cmd === "mark") document.execCommand("hiliteColor", false, "#ffe08a");
          else if (cmd === "clear") clearFormat();
          else if (color) document.execCommand("foreColor", false, color);
        } catch (e) { showErr("样式应用失败: " + e.message); }
        save();
        updateBubble();
      });
    });

    // ---------- 标题栏点击改名（便签名 = 文件名，所见即所得） ----------
    var titleEl = document.getElementById("memotitle");
    var bar = document.getElementById("bar");
    function currentName() {
      return vaultPath.slice(vaultPath.lastIndexOf("/") + 1).replace(/\\.md$/i, "");
    }
    titleEl.addEventListener("click", function () {
      if (!fs) return;
      var input = document.createElement("input");
      input.id = "renameinput";
      input.value = currentName();
      bar.replaceChild(input, titleEl);
      input.focus();
      input.select();
      var done = false;
      function restore() {
        if (input.parentNode) bar.replaceChild(titleEl, input);
      }
      function commit() {
        if (done) return;
        done = true;
        var name = input.value.trim().replace(/[\\\\/:*?"<>|]/g, "-");
        if (!name || name === currentName()) { restore(); return; }
        var newVault = vaultPath.slice(0, vaultPath.lastIndexOf("/")) + "/" + name + ".md";
        var newAbs = path.slice(0, path.lastIndexOf("/")) + "/" + name + ".md";
        if (fs.existsSync(newAbs)) { showErr("同名便签已存在"); restore(); return; }
        save(); // 先把未保存内容落盘到旧文件，再改名，避免改名瞬间丢内容
        try {
          fs.renameSync(path, newAbs);
        } catch (e) { showErr("改名失败: " + e.message); restore(); return; }
        path = newAbs;
        vaultPath = newVault;
        window.__didaPath = newVault; // Obsidian 侧据此跳过浮窗重建
        titleEl.textContent = name;
        try { if (win) win.setTitle(name); } catch (e) { /* 忽略 */ }
        restore();
      }
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); commit(); }
        else if (e.key === "Escape") { done = true; restore(); }
      });
      input.addEventListener("blur", commit);
    });

    // 初次构建编辑区 DOM
    buildEditorDom(extractBody(lastSaved));

    // 文件被外部（Obsidian 内编辑）修改时，同步进浮窗。
    // 仅在「用户正于浮窗内编辑」时跳过，避免覆盖正在输入的内容：
    // 必须同时要求窗口有 OS 焦点 + 焦点元素是编辑区——
    // 窗口失焦时 activeElement 仍指向编辑区，单看它会误判成"正在编辑"导致永不刷新。
    setInterval(function () {
      try {
        if (!fs.existsSync(path)) return;
        var raw = fs.readFileSync(path, "utf8").replace(/\\r\\n/g, "\\n");
        if (raw !== lastSaved) {
          lastSaved = raw;
          var editing = document.hasFocus() && document.activeElement === editor;
          if (!editing) {
            var newBody = extractBody(raw);
            buildEditorDom(newBody);
            var p = parseFrontmatter(raw);
            if (p.fm.color !== undefined) currentColor = p.fm.color;
            if (p.fm.opacity !== undefined) {
              currentOpacity = Math.max(30, Math.min(100, parseInt(p.fm.opacity, 10) || 100));
              opInput.value = currentOpacity;
              opVal.textContent = currentOpacity + "%";
            }
            applyLook(currentColor, currentOpacity);
          }
        }
      } catch (e) { /* 读失败忽略 */ }
    }, 1000);
  } else {
    showErr("Node fs 不可用（webPreferences 未生效），浮窗内容无法写盘");
  }

  document.getElementById("close").addEventListener("click", function () {
    if (win) win.close();
    else window.close();
  });
  // 收起/展开：透明窗口在 Windows 上不支持系统最小化（Electron 限制），
  // 改为 roll-up——高度缩到只剩标题栏，再点恢复。不依赖快捷键/任务栏。
  var collapsed = false, expandHeight = 0;
  document.getElementById("minimize").addEventListener("click", function () {
    if (!win) return;
    try {
      var b = win.getBounds();
      if (!collapsed) {
        expandHeight = b.height;
        win.setBounds({ x: b.x, y: b.y, width: b.width, height: 30 });
        document.getElementById("app").classList.add("collapsed");
        this.textContent = "□";
        this.title = "展开";
        collapsed = true;
      } else {
        win.setBounds({ x: b.x, y: b.y, width: b.width, height: expandHeight || 240 });
        document.getElementById("app").classList.remove("collapsed");
        this.textContent = "—";
        this.title = "收起/展开";
        collapsed = false;
      }
    } catch (e) { showErr("收起失败: " + e.message); }
  });
</script>
</body>
</html>`;
	}
}
