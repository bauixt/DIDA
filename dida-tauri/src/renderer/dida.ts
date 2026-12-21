/**
 * dida API 的 Tauri 实现：与 Electron 版 preload.ts 同名同签名，
 * 上层（renderer/taskIndexFs/calendarView）零改动复用。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface DidaSettings {
	dataRoot: string;
	/** 历史打开过的数据根目录（最近在前） */
	dataRootHistory: string[];
	globalToggleHotkey: string;
	globalNewMemoHotkey: string;
	/** 主窗口外观主题："dark" | "light" | "system"（跟随系统） */
	theme: string;
}

export interface FileEntry {
	rel: string;
	mtime: number;
}

export interface DidaApi {
	getSettings(): Promise<DidaSettings>;
	setSettings(patch: Partial<DidaSettings>): Promise<DidaSettings>;
	chooseRoot(): Promise<string | null>;
	/** 从历史列表切换数据根目录（校验存在，返回最新设置） */
	setRoot(path: string): Promise<DidaSettings>;
	listFiles(): Promise<FileEntry[]>;
	listDirs(): Promise<string[]>;
	readFile(rel: string): Promise<string>;
	writeFile(rel: string, content: string): Promise<boolean>;
	createFile(rel: string, content: string): Promise<boolean>;
	renameFile(oldRel: string, newRel: string): Promise<boolean>;
	deleteFile(rel: string): Promise<boolean>;
	showFloat(rel: string): Promise<void>;
	toggleFloats(): Promise<void>;
	/** 归档/恢复便签（移入/移出 _archive/ 收纳目录），返回移动后的新 rel */
	setMemoArchived(rel: string, archived: boolean): Promise<string>;
	/** 用系统文件管理器打开数据根目录（笔记存储文件夹） */
	openRoot(): Promise<void>;
	onFilesChanged(cb: () => void): void;
	onNotify(cb: (msg: string) => void): void;
}

export const dida: DidaApi = {
	getSettings: () => invoke("settings_get"),
	setSettings: (patch) => invoke("settings_set", { patch }),
	chooseRoot: () => invoke("dir_choose_root"),
	setRoot: (path) => invoke("dir_set_root", { path }),
	listFiles: () => invoke("files_list"),
	listDirs: () => invoke("dirs_list"),
	readFile: (rel) => invoke("file_read", { rel }),
	writeFile: (rel, content) => invoke("file_write", { rel, content }),
	createFile: (rel, content) => invoke("file_create", { rel, content }),
	renameFile: (oldRel, newRel) => invoke("file_rename", { oldRel, newRel }),
	deleteFile: (rel) => invoke("file_delete", { rel }),
	showFloat: (rel) => invoke("float_show", { rel }),
	toggleFloats: () => invoke("float_toggle_all"),
	setMemoArchived: (rel, archived) => invoke("memo_set_archived", { rel, archived }),
	openRoot: async () => {
		try {
			await invoke("open_root");
		} catch (e) {
			// 失败必须让用户看见（此前错误被吞，表现为"点击没反应"）
			await appAlert(`打开文件夹失败：${e instanceof Error ? e.message : String(e)}`);
		}
	},
	onFilesChanged: (cb) => {
		void listen("files-changed", () => cb());
	},
	onNotify: (cb) => {
		void listen("notify", (e) => cb(e.payload as string));
	},
};

// 挂到全局：上层代码用裸 `dida` 标识符访问
(window as unknown as { dida: DidaApi }).dida = dida;

// ---------- 内置对话框 ----------
// Tauri 的 WebView 禁用原生 alert/confirm/prompt（confirm 恒 false、prompt 恒 null），
// 用弹层实现同语义替代。

function dialogFrame(): { overlay: HTMLDivElement; body: HTMLDivElement } {
	const overlay = document.createElement("div");
	overlay.style.cssText =
		"position:fixed;inset:0;background:rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;z-index:9999;";
	const box = document.createElement("div");
	// 颜色走 CSS 变量（--card/--text），随主窗口深浅主题切换
	box.style.cssText =
		"background:var(--card,#fff);border-radius:10px;padding:16px 18px;min-width:260px;max-width:80vw;" +
		"box-shadow:0 8px 30px rgba(0,0,0,0.25);font-size:13px;color:var(--text,#333);";
	const body = document.createElement("div");
	box.appendChild(body);
	overlay.appendChild(box);
	document.body.appendChild(overlay);
	return { overlay, body };
}

const BTN_OK =
	"padding:6px 14px;border:none;border-radius:6px;background:#4a7dff;color:#fff;cursor:pointer;";
const BTN_CANCEL =
	"padding:6px 14px;border:1px solid var(--line,#ddd);border-radius:6px;" +
	"background:var(--card,#fff);color:var(--text,#333);cursor:pointer;";

export function appAlert(msg: string): Promise<void> {
	return new Promise((resolve) => {
		const { overlay, body } = dialogFrame();
		const p = document.createElement("div");
		p.textContent = msg;
		p.style.cssText = "margin-bottom:12px;white-space:pre-wrap;";
		const btn = document.createElement("button");
		btn.textContent = "确定";
		btn.style.cssText = BTN_OK;
		btn.onclick = () => {
			overlay.remove();
			resolve();
		};
		body.appendChild(p);
		body.appendChild(btn);
		btn.focus();
	});
}

export function appConfirm(msg: string): Promise<boolean> {
	return new Promise((resolve) => {
		const { overlay, body } = dialogFrame();
		const p = document.createElement("div");
		p.textContent = msg;
		p.style.cssText = "margin-bottom:12px;white-space:pre-wrap;";
		const row = document.createElement("div");
		row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;";
		const cancel = document.createElement("button");
		cancel.textContent = "取消";
		cancel.style.cssText = BTN_CANCEL;
		const ok = document.createElement("button");
		ok.textContent = "确定";
		ok.style.cssText = BTN_OK;
		cancel.onclick = () => {
			overlay.remove();
			resolve(false);
		};
		ok.onclick = () => {
			overlay.remove();
			resolve(true);
		};
		row.appendChild(cancel);
		row.appendChild(ok);
		body.appendChild(p);
		body.appendChild(row);
		ok.focus();
	});
}

export function appPrompt(msg: string, value: string): Promise<string | null> {
	return new Promise((resolve) => {
		const { overlay, body } = dialogFrame();
		const p = document.createElement("div");
		p.textContent = msg;
		p.style.cssText = "margin-bottom:8px;";
		const input = document.createElement("input");
		input.value = value;
		input.style.cssText =
			"width:100%;box-sizing:border-box;padding:6px 10px;border:1px solid var(--line,#ddd);" +
			"background:var(--card,#fff);color:var(--text,#333);" +
			"border-radius:6px;font-size:13px;margin-bottom:12px;";
		const row = document.createElement("div");
		row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;";
		const cancel = document.createElement("button");
		cancel.textContent = "取消";
		cancel.style.cssText = BTN_CANCEL;
		const ok = document.createElement("button");
		ok.textContent = "确定";
		ok.style.cssText = BTN_OK;
		const done = (v: string | null) => {
			overlay.remove();
			resolve(v);
		};
		cancel.onclick = () => done(null);
		ok.onclick = () => done(input.value.trim());
		input.onkeydown = (e) => {
			if (e.key === "Enter") done(input.value.trim());
			if (e.key === "Escape") done(null);
			e.stopPropagation();
		};
		row.appendChild(cancel);
		row.appendChild(ok);
		body.appendChild(p);
		body.appendChild(input);
		body.appendChild(row);
		input.focus();
		input.select();
	});
}

// alert 直接全局替换（calendarView 等处的 window.alert 自动走弹层）
window.alert = (msg?: unknown) => {
	void appAlert(msg == null ? "" : String(msg));
};
