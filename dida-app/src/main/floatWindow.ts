/**
 * 便签置顶浮窗（独立程序版）。
 * 主进程直接创建 frameless + transparent BrowserWindow，setAlwaysOnTop 置顶；
 * 浮窗内直接用 Node fs 读写文件，主进程 fs.watch 感知外部修改。
 */
import { BrowserWindow, Notification } from "electron";
import * as fs from "fs";
import * as path from "path";
import { ARCHIVE_DIR } from "../shared/types";
export interface FloatBounds {
	x?: number;
	y?: number;
	width: number;
	height: number;
}

interface FloatEntry {
	win: BrowserWindow;
	path: string;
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

/** 便签默认外观（自 shared/types 引入，渲染层也用） */
export { DEFAULT_MEMO_COLOR, DEFAULT_MEMO_OPACITY } from "../shared/types";
import { DEFAULT_MEMO_COLOR, DEFAULT_MEMO_OPACITY } from "../shared/types";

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

/** 外观提示：最近一次使用的外观（新便签/未显式设置的便签沿用） */
export interface LookHint {
	color?: string;
	opacity?: number;
}

/** 依赖注入（由 main.ts 提供） */
export interface FloatDeps {
	dataRoot: () => string;
	getBounds: (p: string) => FloatBounds | undefined;
	setBounds: (p: string, b: FloatBounds) => void;
	getHotkey: () => string;
	getLook: () => LookHint;
	getLastMemo: () => string;
	setLastMemo: (p: string) => void;
}

function notify(msg: string): void {
	console.log("[dida]", msg);
	try {
		if (!Notification.isSupported()) return;
		new Notification({ title: "DIDA", body: msg }).show();
	} catch {
		/* 通知失败静默 */
	}
}

export class FloatManager {
	private entries = new Map<string, FloatEntry>();
	private cascade = 0;
	private deps: FloatDeps | null = null;

	init(deps: FloatDeps): void {
		this.deps = deps;
	}

	private d(): FloatDeps {
		if (!this.deps) throw new Error("FloatManager 未初始化");
		return this.deps;
	}

	/** 相对路径 → vault 内绝对路径 */
	private abs(rel: string): string {
		return path.join(this.d().dataRoot(), rel);
	}

	/** 递归列出根目录下全部 .md 相对路径 */
	private listMarkdown(dir: string, base = ""): string[] {
		const out: string[] = [];
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return out;
		}
		for (const e of entries) {
			if (e.name.startsWith(".")) continue;
			const abs = path.join(dir, e.name);
			const rel = base ? `${base}/${e.name}` : e.name;
			if (e.isDirectory()) out.push(...this.listMarkdown(abs, rel));
			else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(rel);
		}
		return out;
	}

	/** 显示（或聚焦）某便签的浮窗（rel = 数据根目录下的相对路径） */
	/** 显示浮窗并消除透明窗口的显示闪烁：
	 * 先把整窗透明度降为 0，show 完成后再恢复，避开"未绘制完成就可见"的白闪。 */
	private revealSmooth(win: BrowserWindow): void {
		try {
			if (win.isMinimized()) win.restore();
			win.setOpacity(0);
			win.show();
			win.focus();
			setTimeout(() => {
				try {
					win.setOpacity(1);
				} catch {
					/* 窗口已销毁 */
				}
			}, 80);
		} catch {
			win.show();
		}
	}

	/** 全局快捷键「快捷新建便签」：数据根目录新建一张空便签，立即弹出浮窗并聚焦。
	 * 文件内容留空 → 外观走「最近使用」回退链（与列表新建行为一致）。 */
	async createQuick(): Promise<void> {
		const root = this.d().dataRoot();
		if (!root) {
			notify("尚未选择数据根目录，先打开 DIDA 主窗口选择");
			return;
		}
		const d = new Date();
		const p = (n: number) => String(n).padStart(2, "0");
		const base = `便签-${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
		let rel = `${base}.md`;
		for (let i = 2; fs.existsSync(path.join(root, rel)); i++) rel = `${base}-${i}.md`;
		try {
			fs.writeFileSync(path.join(root, rel), "", "utf8");
		} catch (e) {
			notify(`新建便签失败：${e instanceof Error ? e.message : String(e)}`);
			return;
		}
		await this.show(rel);
	}

	async show(rel: string): Promise<void> {
		const existed = this.entries.get(rel);
		if (existed) {
			this.revealSmooth(existed.win);
			return;
		}

		const absPath = this.abs(rel);
		if (!fs.existsSync(absPath)) {
			notify(`便签不存在：${rel}`);
			return;
		}

		const memo = this.readMemo(absPath);
		// 未显式设置外观的便签：沿用最近一次使用的外观（记住历史）
		const look = this.d().getLook();
		const color = memo.color ?? look.color ?? DEFAULT_MEMO_COLOR;
		const opacity = memo.opacity ?? look.opacity ?? DEFAULT_MEMO_OPACITY;
		const body = memo.body;
		// 标题栏显示 = 文件名（去 .md），点击可直接改名（所见即所得）
		const displayTitle = rel
			.slice(rel.lastIndexOf("/") + 1)
			.replace(/\.md$/i, "");
		const win = this.createWindow(rel, color, opacity, body, displayTitle, absPath);
		if (!win) return;
		this.entries.set(rel, { win, path: rel });
		this.d().setLastMemo(rel);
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
				notify("还没有便签，先用「新建便签」创建一张");
				return;
			}
			await this.show(latest);
			return;
		}
		let allVisible = true;
		for (const e of this.entries.values()) {
			const win = e.win;
			if (!win.isVisible() || win.isMinimized()) {
				this.revealSmooth(win);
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

	/** 便签被归档收纳时调用：销毁其浮窗并移除登记。
	 * close 事件会把位置记忆存到原 rel 键，恢复后无缝命中。 */
	closeByPath(rel: string): void {
		const e = this.entries.get(rel);
		if (!e) return;
		(e.win as { destroy(): void }).destroy();
		this.entries.delete(rel);
	}

	// 系统级全局快捷键由 main.ts 直接用 electron globalShortcut 管理，浮窗不再自理

	/** 最近修改的便签（相对路径），无则 null。已归档（_archive/）的不算 */
	private latestMemoPath(): string | null {
		const root = this.d().dataRoot();
		let latest: string | null = null;
		let latestMtime = -1;
		for (const rel of this.listMarkdown(root)) {
			if (rel === ARCHIVE_DIR || rel.startsWith(ARCHIVE_DIR + "/")) continue;
			try {
				const mtime = fs.statSync(this.abs(rel)).mtimeMs;
				if (mtime > latestMtime) {
					latestMtime = mtime;
					latest = rel;
				}
			} catch {
				/* 文件刚好被删，跳过 */
			}
		}
		return latest;
	}

	/** 读取便签 frontmatter 外观 + 正文（同步；统一 CRLF→LF）。
	 * color/opacity 为 null 表示文件里未显式设置（调用方用「最近使用外观」兜底）。 */
	private readMemo(absPath: string): {
		color: string | null;
		opacity: number | null;
		body: string;
	} {
		let content = "";
		try {
			content = fs.readFileSync(absPath, "utf8");
		} catch {
			return { color: null, opacity: null, body: "" };
		}
		content = content.replace(/\r\n/g, "\n");
		const lines = content.split("\n");
		let color: string | null = null;
		let opacity: number | null = null;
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
						if (c) color = c;
					} else opacity = Math.max(30, Math.min(100, parseInt(m[2], 10) || DEFAULT_MEMO_OPACITY));
				}
			}
		}
		return { color, opacity, body: lines.slice(bodyStart).join("\n") };
	}

	private createWindow(
		filePath: string,
		color: string,
		opacity: number,
		body: string,
		displayTitle: string,
		absPath: string
	): BrowserWindow | null {
		const saved = this.d().getBounds(filePath);
		const base = saved ?? DEFAULT_BOUNDS;
		// 无保存位置时级联偏移，避免重叠
		const x = base.x ?? 120 + (this.cascade % 6) * 28;
		const y = base.y ?? 120 + (this.cascade % 6) * 28;
		this.cascade++;

		const html = this.buildHtml(color, opacity, esc(body), displayTitle, absPath, filePath);

		let win: BrowserWindow;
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
			});
		} catch (e) {
			console.error("[dida] 创建浮窗失败", e);
			notify("创建便签浮窗失败，详见开发者控制台");
			return null;
		}

		win.setAlwaysOnTop(true, "screen-saver");
		win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

		// 关闭时保存位置尺寸
		win.on("closed", () => {
			this.entries.delete(filePath);
		});
		win.on("close", () => {
			const b = win.getBounds();
			this.d().setBounds(filePath, b);
		});

		// 浮窗 → 文件：浮窗内直接用 fs 写盘，主进程 fs.watch 感知外部编辑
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
		// CM6 编辑器内核打包产物：构建时由 build.mjs 生成 dist/float-editor.js，
		// 浮窗是 data:URL 页面无法引用外部脚本，整体内联（防 </script> 截断）
		let floatEditorBundle = "";
		try {
			floatEditorBundle = fs
				.readFileSync(path.join(__dirname, "float-editor.js"), "utf8")
				.replace(/<\/script/gi, "<\\/script");
		} catch {
			floatEditorBundle = "";
		}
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
  /* 编辑区：CodeMirror 6 挂载容器（文档=纯 Markdown 文本，渲染全走 decoration） */
  #editor {
    flex: 1; overflow: hidden; outline: none;
    background: transparent; padding: 8px 10px; box-sizing: border-box;
    font-size: 13px; line-height: 1.6; color: rgba(0,0,0,0.85);
    font-family: inherit;
  }
  #editor:focus { outline: none; }
  /* CM6 基础外观：跟随便签底色/字体，光标继承文字色 */
  #editor .cm-editor { height: 100%; background: transparent; }
  #editor .cm-editor.cm-focused { outline: none; }
  #editor .cm-scroller {
    overflow: auto; font-family: inherit; font-size: 13px; line-height: 1.6;
    word-break: break-word;
  }
  #editor .cm-content { padding: 0; caret-color: currentColor; }
  #editor .cm-cursor { border-left-color: currentColor; }
  #editor .cm-content ::selection { background: rgba(100, 149, 237, 0.35); }
  #editor .cm-selectionBackground { background: rgba(100, 149, 237, 0.25) !important; }
  #editor img.inimg {
    max-width: 100%; max-height: 220px; display: block;
    border-radius: 6px; cursor: zoom-in;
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
  /* 选中文字弹出的样式条（加粗/删除线/高亮/颜色）：固定便签底部，深色风。
     作为 #app 的 flex 子项放在编辑区之后，天然贴底，不参与文本流。 */
  #bubble {
    display: none; align-items: center; justify-content: center;
    gap: 4px; padding: 5px 8px; margin: 0 8px 8px;
    background: rgba(32, 36, 43, 0.96); border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 10px; box-shadow: 0 -2px 10px rgba(0, 0, 0, 0.18);
    user-select: none;
  }
  #bubble.open { display: flex; }
  #bubble button {
    border: none; background: none; cursor: pointer; font-size: 12px;
    min-width: 24px; height: 24px; border-radius: 5px; color: #d8dce2; padding: 0 4px;
  }
  #bubble button:hover { background: rgba(255, 255, 255, 0.12); }
  #bubble .bsep { width: 1px; height: 14px; background: rgba(255, 255, 255, 0.18); margin: 0 3px; }
  #bubble .bdot {
    width: 14px !important; height: 14px !important; min-width: 14px !important;
    border-radius: 50% !important; padding: 0 !important;
    border: 1px solid rgba(255, 255, 255, 0.35) !important;
  }
  /* md 渲染（decoration）：标题/列表/横线/行内样式
     注意：CM6 坐标系不认 margin（命中测试会逐行漂移），行距一律用 padding */
  #editor .cm-line.md-h1, #editor .cm-line.md-h2, #editor .cm-line.md-h3 {
    font-weight: 700; line-height: 1.4; padding: 4px 0 2px;
  }
  #editor .cm-line.md-h1 { font-size: 19px; }
  #editor .cm-line.md-h2 { font-size: 16px; }
  #editor .cm-line.md-h3 { font-size: 14px; }
  #editor .cm-line.md-li, #editor .cm-line.md-oli { position: relative; padding-left: 16px; }
  #editor .cm-line.md-li::before {
    content: "•"; position: absolute; left: 3px; color: inherit; opacity: 0.75;
  }
  #editor .cm-line.md-oli { counter-increment: mdoli; }
  #editor .cm-line.md-oli::before {
    content: counter(mdoli) "."; position: absolute; left: 0;
    font-size: 0.9em; opacity: 0.75;
  }
  /* 有序列表序号按"连续 md-oli 段"重新计数：任何非 md-oli 行都重置计数器 */
  #editor { counter-reset: mdoli; }
  #editor .cm-line:not(.md-oli) { counter-reset: mdoli; }
  #editor .md-hr {
    display: block; border-top: 1px solid rgba(128, 128, 128, 0.55);
    padding: 7px 0; height: 0; user-select: none; width: 100%;
    box-sizing: content-box;
  }
  #editor .md-b { font-weight: 700; }
  #editor .md-s { text-decoration: line-through; opacity: 0.8; }
  /* 高亮是浅黄底，文字必须深色，否则深色便签上白字+黄底看不清 */
  #editor .md-k { background: #ffe08a; color: #2b2b2b; border-radius: 2px; padding: 0 1px; }
  #editor .md-imgwrap { display: inline-block; padding: 4px 0; }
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
    <button id="minimize" title="最小化">—</button>
    <button id="gear" title="颜色与透明度">⚙</button>
    <button id="close" title="关闭">×</button></div>
  <div id="err"></div>
  <div id="tools">
    <div class="lbl">颜色</div>
    <div class="row" id="palette"></div>
    <div class="lbl">透明度 <span id="opval">${opacity}%</span></div>
    <div class="oprow"><input type="range" id="opacity" min="30" max="100" step="5" value="${opacity}"></div>
  </div>
  <div id="editor" spellcheck="false"></div>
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
<script>${floatEditorBundle}</script>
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
  if (!window.createFloatEditor) showErr("编辑器内核未加载（float-editor.js 缺失）");

  var fs = null, win = null;
  try { fs = require("fs"); } catch (e) { showErr("fs 不可用: " + e.message); }
  try {
    win = require("@electron/remote").getCurrentWindow();
  } catch (e) {
    try { win = require("electron").remote && require("electron").remote.getCurrentWindow(); }
    catch (e2) { /* 走下方 IPC 兜底 */ }
  }
  // 独立程序版兜底：无 remote 模块，走 IPC 桥（主进程按 sender 定位窗口）
  if (!win) {
    try {
      var __ipc = require("electron").ipcRenderer;
      win = {
        getBounds: function () { return __ipc.sendSync("float:win:getBounds"); },
        setBounds: function (b) { __ipc.send("float:win:setBounds", b); },
        close: function () { __ipc.send("float:win:close"); },
        setTitle: function (t) { __ipc.send("float:win:setTitle", t); },
        minimize: function () { __ipc.send("float:win:minimize"); }
      };
    } catch (e3) { /* 下方 close 用 window.close() 兜底 */ }
  }

  var path = ${JSON.stringify(absPath)};
  // vault 相对路径：Obsidian 侧用它识别"浮窗自己改名"（__didaPath 与新路径一致则跳过重建）
  var vaultPath = ${JSON.stringify(vaultPath)};
  window.__didaPath = vaultPath;
  // 取父目录：同时兼容 / 与 \（Windows 绝对路径是反斜杠，lastIndexOf("/") 会返回 -1）
  function parentDir(p) {
    var i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\\\"));
    return i > 0 ? p.slice(0, i) : "";
  }
  var editorEl = document.getElementById("editor");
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

    // ---------- 正文保存（防抖 300ms；文档=纯 Markdown，getText() 即文件正文） ----------

    function save() {
      try {
        var raw = fs.existsSync(path) ? fs.readFileSync(path, "utf8").replace(/\\r\\n/g, "\\n") : "";
        var p = parseFrontmatter(raw);
        var body = editor ? editor.getText() : "";
        var out;
        if (p.fmEnd > 0) out = p.lines.slice(0, p.fmEnd + 1).join("\\n") + "\\n" + body;
        else out = body;
        lastSaved = out;
        fs.writeFileSync(path, out);
      } catch (e) { showErr("保存失败: " + e.message + " | path=" + path); }
    }

    function saveSoon() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 300);
    }

    // ---------- 选中文字弹出的样式条（固定便签底部深色风，显隐由内核选区回调驱动） ----------
    var editor = null;
    var bubble = document.getElementById("bubble");
    // mousedown 拦截默认行为：点按钮不丢编辑器焦点
    bubble.addEventListener("mousedown", function (e) { e.preventDefault(); });
    Array.prototype.forEach.call(bubble.querySelectorAll("button"), function (btn) {
      btn.addEventListener("click", function () {
        var cmd = btn.getAttribute("data-cmd") || "color";
        var color = btn.getAttribute("data-color");
        try {
          if (editor) { editor.bubbleCommand(cmd, color); save(); }
        } catch (e) { showErr("样式应用失败: " + e.message); }
      });
    });

    // ---------- 图片（编辑器宿主实现：读 vault 附件目录 / 粘贴写盘） ----------

    var imgCache = {}; // 绝对路径 → dataURL，避免重复读盘
    var lightbox = document.getElementById("lightbox");
    var lightboximg = document.getElementById("lightboximg");

    lightbox.addEventListener("click", function () {
      lightbox.style.display = "none";
      lightboximg.src = "";
    });

    function findImageFile(name) {
      var memoDir = parentDir(path);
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

    function stamp() {
      var d = new Date();
      function p(n) { return String(n).padStart(2, "0"); }
      return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + "-" + d.getMilliseconds();
    }

    // ---------- 编辑器宿主：内核（CM6）平台无关，能力全部由此注入 ----------
    var editorHost = {
      // 按附件名读图片 dataURL（未找到返回 null，内核显示占位）
      readImage: function (name) {
        try {
          var fp = findImageFile(name);
          return Promise.resolve(fp ? readAsDataURL(fp) : null);
        } catch (e) { return Promise.resolve(null); }
      },
      // 保存粘贴的图片，返回可插入的附件名
      savePastedImage: function (data, ext) {
        try {
          var memoDir = parentDir(path);
          var attachDir = memoDir + "/attachments";
          if (!fs.existsSync(attachDir)) fs.mkdirSync(attachDir, { recursive: true });
          var name = "便签图片-" + stamp() + "." + ext;
          fs.writeFileSync(attachDir + "/" + name, data);
          return Promise.resolve(name);
        } catch (e) {
          showErr("图片写盘失败: " + (e && e.message ? e.message : e));
          return Promise.resolve(null);
        }
      },
      // 点击图片放大查看
      onImageClick: function (url) {
        lightboximg.src = url;
        lightbox.style.display = "flex";
      },
      // 文档变化（防抖写盘）
      onDocChange: saveSoon,
      // 选区变化（控制样式条显隐）
      onSelectionChange: function (hasSelection) {
        bubble.classList.toggle("open", hasSelection);
      }
    };

    if (window.createFloatEditor) {
      editor = window.createFloatEditor(editorEl, extractBody(lastSaved), editorHost);
      // 细滚动条自动隐藏：滚动时浮现，停手 700ms 后隐去（CM6 滚动发生在内部 scroller 上）
      var scrollTimer = null;
      editor.view.scrollDOM.addEventListener("scroll", function () {
        editorEl.classList.add("scrolling");
        if (scrollTimer) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(function () { editorEl.classList.remove("scrolling"); }, 700);
      });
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
      // 深色底自动切换浅色文字（0.8 透明度，避免纯白刺眼）；CM6 内部全部继承容器文字色
      var textMain = dark ? "rgba(255,255,255,0.8)" : "rgba(0,0,0,0.85)";
      var textSub = dark ? "rgba(255,255,255,0.6)" : "rgba(0,0,0,0.55)";
      editorEl.style.color = textMain;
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
        // 同步给主进程记住「最近使用的外观」，新建/未设置的便签沿用
        try { require("electron").ipcRenderer.send("float:look", color || "", opacityPct); } catch (e2) { /* 忽略 */ }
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
        // vault 相对路径用 / 拼接；根目录文件没有 "/"，直接就是新文件名
        var vi = vaultPath.lastIndexOf("/");
        var newVault = vi > 0 ? vaultPath.slice(0, vi) + "/" + name + ".md" : name + ".md";
        // 绝对路径是 Windows 反斜杠，必须用 parentDir（lastIndexOf("/") 会得 -1）
        var dirAbs = parentDir(path);
        var newAbs = dirAbs ? dirAbs + "\\\\" + name + ".md" : name + ".md";
        if (fs.existsSync(newAbs)) { showErr("同名便签已存在"); restore(); return; }
        save(); // 先把未保存内容落盘到旧文件，再改名，避免改名瞬间丢内容
        try {
          fs.renameSync(path, newAbs);
        } catch (e) { showErr("改名失败: " + e.message); restore(); return; }
        var oldVault = vaultPath;
        path = newAbs;
        vaultPath = newVault;
        window.__didaPath = newVault; // Obsidian 侧据此跳过浮窗重建
        // 通知主进程迁移浮窗登记（否则列表里再点旧名会开出重复浮窗）
        try { require("electron").ipcRenderer.send("float:renamed", oldVault, newVault); } catch (e4) { /* 忽略 */ }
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

    // 文件被外部（Obsidian 内编辑）修改时，同步进浮窗。
    // 仅在「用户正于浮窗内编辑」时跳过，避免覆盖正在输入的内容：
    // 必须同时要求窗口有 OS 焦点 + 焦点在编辑器内——
    // 窗口失焦时焦点元素仍指向编辑器，单看它会误判成"正在编辑"导致永不刷新。
    setInterval(function () {
      try {
        if (!fs.existsSync(path)) return;
        var raw = fs.readFileSync(path, "utf8").replace(/\\r\\n/g, "\\n");
        if (raw !== lastSaved) {
          lastSaved = raw;
          var editing = document.hasFocus() && editor && editor.isFocused();
          if (!editing && editor) {
            editor.setText(extractBody(raw));
            var p2 = parseFrontmatter(raw);
            if (p2.fm.color !== undefined) currentColor = p2.fm.color;
            if (p2.fm.opacity !== undefined) {
              currentOpacity = Math.max(30, Math.min(100, parseInt(p2.fm.opacity, 10) || 100));
              opInput.value = String(currentOpacity);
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
  // 最小化：交给系统最小化到任务栏（透明窗口的恢复缩水由主进程在 restore 时修复）
  document.getElementById("minimize").addEventListener("click", function () {
    if (!win) return;
    try { win.minimize(); } catch (e) { showErr("最小化失败: " + e.message); }
  });
</script>
</body>
</html>`;
	}
}
