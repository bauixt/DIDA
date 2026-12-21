/**
 * 便签浮窗前端（自 Electron 版 floatWindow.buildHtml 内嵌脚本移植）：
 * 即时写盘、颜色/透明度、改名、图片粘贴、外部修改轮询。
 * Electron fs/ipc → Rust 命令（float_*）；electron remote → @tauri-apps/api/window。
 * 编辑器内核：floatEditor.ts（CodeMirror 6，文档=纯 Markdown 文本，渲染全走 decoration）。
 */
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createFloatEditor, type FloatEditor, type FloatEditorHost } from "./floatEditor";

interface FloatData {
	rel: string;
	title: string;
	color: string;
	opacity: number;
	body: string;
	/** 任务状态（空 = 未设置，按默认「进行中」显示） */
	status: string;
}

const win = getCurrentWindow();

// 错误直显：浮窗无 DevTools，把异常显示在标题下方红色条
function showErr(msg: string): void {
	const el = document.getElementById("err") as HTMLElement;
	el.style.display = "block";
	el.textContent = "[浮窗错误] " + msg;
	console.error(msg);
}
window.onerror = (msg, _src, line) => {
	showErr(String(msg) + " (line " + line + ")");
	return false;
};

/** 编辑器挂载容器（编辑器内核在初始化时挂载进来） */
const editorEl = document.getElementById("editor") as HTMLDivElement;
const titleEl = document.getElementById("memotitle") as HTMLSpanElement;
const bar = document.getElementById("bar") as HTMLDivElement;
const opInput = document.getElementById("opacity") as HTMLInputElement;
const opVal = document.getElementById("opval") as HTMLSpanElement;

/** 便签预设色板（F20：≥6 色） */
const PALETTE = [
	"#fff4b8", // 便签黄
	"#ffd6e0", // 粉
	"#d4f5d4", // 绿
	"#d6e9ff", // 蓝
	"#efe0ff", // 紫
	"#ffe2c9", // 橙
	"#e8e8e8", // 灰
	"#1c2733", // 深蓝灰
];

let rel = "";
let title = "";
let saveTimer: number | null = null;
let lastSaved = "";
let currentColor = PALETTE[0];
let currentOpacity = 80;

function extractBody(raw: string): string {
	const lines = raw.split("\n");
	if (lines[0] && lines[0].trim() === "---") {
		const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		if (end > 0) return lines.slice(end + 1).join("\n");
	}
	return raw;
}

/** 只取 color/opacity 两个键（外部修改轮询用） */
function parseFmLook(raw: string): { color?: string; opacity?: number } {
	const lines = raw.split("\n");
	if (!lines[0] || lines[0].trim() !== "---") return {};
	const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
	if (end < 0) return {};
	const out: { color?: string; opacity?: number } = {};
	for (let i = 1; i < end; i++) {
		const m = lines[i].match(/^(\w+):\s*(.*)$/);
		if (!m) continue;
		const v = m[2].trim().replace(/^["']|["']$/g, "");
		if (m[1] === "color" && v) out.color = v;
		if (m[1] === "opacity") {
			const n = parseInt(v, 10);
			if (!isNaN(n)) out.opacity = Math.max(30, Math.min(100, n));
		}
	}
	return out;
}

/** 只取 status 键（外部修改轮询用） */
function parseFmStatus(raw: string): string {
	const lines = raw.split("\n");
	if (!lines[0] || lines[0].trim() !== "---") return "";
	const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
	if (end < 0) return "";
	for (let i = 1; i < end; i++) {
		const m = lines[i].match(/^(\w+):\s*(.*)$/);
		if (m && m[1] === "status") return m[2].trim().replace(/^["']|["']$/g, "");
	}
	return "";
}

// ---------- 编辑器宿主（Tauri 实现：Rust 命令读写图片/附件） ----------

// 内联图片引擎：附件名 → 绝对路径 → dataURL（读图全部异步，内核内部带占位/缓存）
const imgCache: Record<string, string> = {}; // 绝对路径 → dataURL，避免重复读盘
const lightbox = document.getElementById("lightbox")!;
const lightboximg = document.getElementById("lightboximg") as HTMLImageElement;

lightbox.addEventListener("click", () => {
	lightbox.style.display = "none";
	lightboximg.src = "";
});

async function findImageFile(name: string): Promise<string | null> {
	return invoke<string | null>("float_find_image", { name });
}

async function readAsDataURL(p: string): Promise<string> {
	if (imgCache[p]) return imgCache[p];
	const url = await invoke<string>("float_read_dataurl", { path: p });
	imgCache[p] = url;
	return url;
}

function stamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + "-" + d.getMilliseconds();
}

/** Uint8Array → base64（分块 btoa，避免超长字符串一次进栈） */
function bufToB64(buf: Uint8Array): string {
	let bin = "";
	const chunk = 0x8000;
	for (let i = 0; i < buf.length; i += chunk) {
		bin += String.fromCharCode(...buf.subarray(i, i + chunk));
	}
	return btoa(bin);
}

// ---------- 保存正文（防抖 300ms；文档=纯 Markdown，直接写盘） ----------

async function save(): Promise<void> {
	try {
		const body = editor ? editor.getText() : "";
		lastSaved = await invoke<string>("float_save_body", { body });
	} catch (e) {
		showErr("保存失败: " + (e instanceof Error ? e.message : String(e)));
	}
}

function saveSoon(): void {
	if (saveTimer !== null) clearTimeout(saveTimer);
	saveTimer = window.setTimeout(() => {
		saveTimer = null;
		void save();
	}, 300);
}

// ---------- 外观设置（F20/F21）：写回 frontmatter 并实时改底色 ----------

function isDark(hex: string): boolean {
	const m = String(hex).replace("#", "");
	if (!/^[0-9a-fA-F]{6}$/.test(m)) return false;
	const r = parseInt(m.slice(0, 2), 16), g = parseInt(m.slice(2, 4), 16), b = parseInt(m.slice(4, 6), 16);
	return 0.299 * r + 0.587 * g + 0.114 * b < 140;
}

function hexToRgba(hex: string, alpha: number): string {
	const m = String(hex).replace("#", "");
	if (!/^[0-9a-fA-F]{6}$/.test(m)) return "rgba(255,244,179," + alpha + ")";
	return "rgba(" + parseInt(m.slice(0, 2), 16) + "," + parseInt(m.slice(2, 4), 16) + "," + parseInt(m.slice(4, 6), 16) + "," + alpha + ")";
}

function applyLook(color: string, opacityPct: number): void {
	const dark = isDark(color);
	document.getElementById("app")!.style.background = color
		? hexToRgba(color, opacityPct / 100)
		: "rgba(255,244,179," + opacityPct / 100 + ")";
	// 深色底自动切换浅色文字（0.8 透明度，避免纯白刺眼）
	const textMain = dark ? "rgba(255,255,255,0.8)" : "rgba(0,0,0,0.85)";
	const textSub = dark ? "rgba(255,255,255,0.6)" : "rgba(0,0,0,0.55)";
	// 编辑区文字色挂在外层容器上，CM6 内部全部继承
	editorEl.style.color = textMain;
	document.getElementById("bar")!.style.color = textSub;
	const hoverBg = dark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.12)";
	(["gear", "close", "minimize"] as const).forEach((id) => {
		const btn = document.getElementById(id);
		if (!btn) return;
		btn.style.color = textSub;
		btn.onmouseenter = () => { btn.style.background = hoverBg; };
		btn.onmouseleave = () => { btn.style.background = "none"; };
	});
	// 工具条始终白底，不随底色变化
}

async function saveLook(color: string, opacityPct: number): Promise<void> {
	try {
		lastSaved = await invoke<string>("float_save_look", { color, opacity: opacityPct });
	} catch (e) {
		showErr("外观保存失败: " + (e instanceof Error ? e.message : String(e)));
	}
}

// 工具条展开/收起
const tools = document.getElementById("tools")!;
document.getElementById("gear")!.addEventListener("click", () => {
	tools.classList.toggle("open");
});

// 色板
const palette = document.getElementById("palette")!;
function buildPalette(): void {
	PALETTE.forEach((c) => {
		const sw = document.createElement("div");
		sw.className = "swatch" + (c === currentColor ? " active" : "");
		sw.style.background = c;
		sw.title = c;
		sw.addEventListener("click", () => {
			currentColor = c;
			palette.querySelectorAll(".swatch").forEach((s) => s.classList.remove("active"));
			sw.classList.add("active");
			applyLook(currentColor, currentOpacity);
			void saveLook(currentColor, currentOpacity);
		});
		palette.appendChild(sw);
	});
}

// 透明度滑杆（30–100，步进 5）
opInput.addEventListener("input", () => {
	currentOpacity = parseInt(opInput.value, 10);
	opVal.textContent = currentOpacity + "%";
	applyLook(currentColor, currentOpacity);
});
opInput.addEventListener("change", () => {
	void saveLook(currentColor, currentOpacity);
});

// ---------- 任务状态（写回 frontmatter status，浮窗/日历/Obsidian 三处同步） ----------
const statusSel = document.getElementById("statusSel") as HTMLSelectElement;
statusSel.addEventListener("change", () => {
	void (async () => {
		try {
			lastSaved = await invoke<string>("float_save_status", { status: statusSel.value });
		} catch (e) {
			showErr("状态保存失败: " + (e instanceof Error ? e.message : String(e)));
		}
	})();
});

// ---------- 选中文字弹出的样式条（加粗/删除线/高亮/文字颜色） ----------
// 显隐由编辑器内核的 onSelectionChange 驱动（固定便签底部，深色风见 CSS）
const bubble = document.getElementById("bubble")!;
bubble.addEventListener("mousedown", (e) => { e.preventDefault(); });
bubble.querySelectorAll("button").forEach((btn) => {
	btn.addEventListener("click", () => {
		const cmd = btn.getAttribute("data-cmd") || "color";
		const color = btn.getAttribute("data-color");
		try {
			editor?.bubbleCommand(cmd, color ?? undefined);
			void save();
		} catch (e) { showErr("样式应用失败: " + (e instanceof Error ? e.message : String(e))); }
	});
});

// ---------- 标题栏点击改名（便签名 = 文件名，所见即所得） ----------
function currentName(): string {
	return title;
}
titleEl.addEventListener("click", () => {
	const input = document.createElement("input");
	input.id = "renameinput";
	input.value = currentName();
	bar.replaceChild(input, titleEl);
	input.focus();
	input.select();
	let done = false;
	function restore(): void {
		if (input.parentNode) bar.replaceChild(titleEl, input);
	}
	async function commit(): Promise<void> {
		if (done) return;
		done = true;
		const name = input.value.trim().replace(/[\\/:*?"<>|]/g, "-");
		if (!name || name === currentName()) { restore(); return; }
		try {
			// 先把未保存内容落盘到旧文件，再改名，避免改名瞬间丢内容
			if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null; }
			await save();
			const newRel = await invoke<string>("float_rename", { newTitle: name });
			rel = newRel;
			title = name;
			titleEl.textContent = name;
			await win.setTitle(name);
		} catch (e) {
			showErr("改名失败: " + (e instanceof Error ? e.message : String(e)));
		}
		restore();
	}
	input.addEventListener("keydown", (e) => {
		if (e.key === "Enter") { e.preventDefault(); void commit(); }
		else if (e.key === "Escape") { done = true; restore(); }
	});
	input.addEventListener("blur", () => { void commit(); });
});

// ---------- 文件被外部修改时同步进浮窗 ----------
// 仅在「用户正于浮窗内编辑」时跳过，避免覆盖正在输入的内容：
// 必须同时要求窗口有 OS 焦点 + 焦点在编辑器内——
// 窗口失焦时焦点元素仍指向编辑器，单看它会误判成"正在编辑"导致永不刷新。
setInterval(() => {
	void (async () => {
		try {
			const raw = await invoke<string>("float_read_raw");
			if (!raw) return; // 文件不存在/读失败，跳过
			if (raw !== lastSaved && editor) {
				lastSaved = raw;
				const editing = document.hasFocus() && editor.isFocused();
				if (!editing) {
					editor.setText(extractBody(raw));
					const look = parseFmLook(raw);
					if (look.color !== undefined) currentColor = look.color;
					if (look.opacity !== undefined) {
						currentOpacity = look.opacity;
						opInput.value = String(currentOpacity);
						opVal.textContent = currentOpacity + "%";
					}
					applyLook(currentColor, currentOpacity);
					statusSel.value = parseFmStatus(raw) || "进行中";
				}
			}
		} catch { /* 读失败忽略 */ }
	})();
}, 1000);

// ---------- 初始化 ----------

document.getElementById("close")!.addEventListener("click", () => {
	win.close(); // 关闭时的位置保存由 Rust 侧 CloseRequested 处理
});
document.getElementById("minimize")!.addEventListener("click", () => {
	win.minimize().catch((e) => showErr("最小化失败: " + String(e)));
});

let editor: FloatEditor | null = null;

// 编辑器宿主能力（Tauri 版）：图片读写走 Rust 命令，外观/保存由本文件负责
const editorHost: FloatEditorHost = {
	async readImage(name) {
		try {
			const p = await findImageFile(name);
			if (!p) return null;
			return await readAsDataURL(p);
		} catch { return null; }
	},
	async savePastedImage(data, ext) {
		try {
			const name = "便签图片-" + stamp() + "." + ext;
			await invoke<string>("float_save_attachment", { name, data: bufToB64(data) });
			return name;
		} catch (e) {
			showErr("图片写盘失败: " + (e instanceof Error ? e.message : String(e)));
			return null;
		}
	},
	onImageClick(url) {
		lightboximg.src = url;
		lightbox.style.display = "flex";
	},
	onDocChange: saveSoon,
	onSelectionChange(hasSelection) {
		bubble.classList.toggle("open", hasSelection);
	},
};

void (async () => {
	try {
		const d = await invoke<FloatData>("float_init");
		rel = d.rel;
		title = d.title;
		currentColor = d.color || PALETTE[0];
		currentOpacity = d.opacity || 80;
		titleEl.textContent = title;
		opInput.value = String(currentOpacity);
		opVal.textContent = currentOpacity + "%";
		statusSel.value = d.status || "进行中";
		buildPalette();
		applyLook(currentColor, currentOpacity);
		editor = createFloatEditor(editorEl, d.body, editorHost);
		// 细滚动条自动隐藏：滚动时浮现，停手 700ms 后隐去（CM6 滚动发生在内部 scroller 上）
		let scrollTimer: number | null = null;
		editor.view.scrollDOM.addEventListener("scroll", () => {
			editorEl.classList.add("scrolling");
			if (scrollTimer !== null) clearTimeout(scrollTimer);
			scrollTimer = window.setTimeout(() => { editorEl.classList.remove("scrolling"); }, 700);
		});
		// 测试/调试：?debug 时暴露编辑器句柄（正常入口不带此参数）
		if (new URLSearchParams(location.search).has("debug")) {
			(window as unknown as { __didaEditor?: FloatEditor }).__didaEditor = editor;
		}
		// 对齐「最后已知内容」，避免外部修改轮询误判刚加载的内容为外部改动
		lastSaved = await invoke<string>("float_read_raw");
	} catch (e) {
		showErr("浮窗初始化失败: " + (e instanceof Error ? e.message : String(e)));
	}
})();
