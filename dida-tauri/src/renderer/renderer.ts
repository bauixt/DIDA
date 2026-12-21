/**
 * 渲染层：便签列表卡片流 + 新建（可选目录）+ 浮窗打开 + 设置。
 */
import type { DidaApi } from "./dida";
import { appAlert, appConfirm, appPrompt } from "./dida";
import { DEFAULT_MEMO_COLOR, isArchivedRel, MEMO_STATUSES, todayStr } from "../shared/types";
import { TaskIndexFs } from "./taskIndexFs";
import { CalendarView } from "./calendarView";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";

declare const dida: DidaApi;

interface MemoCard {
	rel: string;
	mtime: number;
	title: string;
	preview: string;
	color: string;
	/** 任务状态：未开始/进行中/已完成/已放弃（空 = 未设置） */
	status: string;
	/** 文件位于 _archive/ 收纳目录（路径即归档状态） */
	archived: boolean;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
	document.getElementById(id) as T;

let cards: MemoCard[] = [];
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

/** 解析便签内容 → 卡片信息（frontmatter color/status + 首个非空正文行做预览） */
function parseMemo(rel: string, mtime: number, content: string): MemoCard {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	let color = DEFAULT_MEMO_COLOR;
	let status = "";
	let bodyStart = 0;
	if (lines[0]?.trim() === "---") {
		const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		if (end > 0) {
			bodyStart = end + 1;
			for (let i = 1; i < end; i++) {
				const m = lines[i].match(/^(\w+):\s*(.*)$/);
				if (!m) continue;
				const v = m[2].trim().replace(/^["']|["']$/g, "");
				if (m[1] === "color" && v) color = v;
				else if (m[1] === "status" && v) status = v;
			}
		}
	}
	const body = lines.slice(bodyStart);
	const preview = body.map((l) => l.trim()).find((l) => l !== "") ?? "";
	const title = rel.slice(rel.lastIndexOf("/") + 1).replace(/\.md$/i, "");
	return { rel, mtime, title, preview, color, status, archived: isArchivedRel(rel) };
}

/** 状态中文 → 徽标样式类 */
function statusClassOf(status: string): string {
	switch (status) {
		case "进行中": return "doing";
		case "已完成": return "done";
		case "已放弃": return "cancelled";
		default: return "todo";
	}
}

function fmtTime(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function refresh(): Promise<void> {
	const files = await dida.listFiles();
	const parsed = await Promise.all(
		files.map(async (f: { rel: string; mtime: number }) => {
			try {
				return parseMemo(f.rel, f.mtime, await dida.readFile(f.rel));
			} catch {
				return null;
			}
		})
	);
	cards = parsed.filter((c): c is MemoCard => c !== null);
	cards.sort((a, b) => b.mtime - a.mtime);
	render();
}

/** 「已归档」折叠区是否收起（localStorage 持久化，默认收起） */
let archivedCollapsed = localStorage.getItem("dida.archivedCollapsed") !== "0";

/** 勾选一个便签：归档（移入收纳目录）或恢复，带滴答式动画 */
async function toggleArchived(c: MemoCard, el: HTMLElement): Promise<void> {
	if (el.classList.contains("is-busy")) return;
	el.classList.add("is-busy");
	// 归档动画：划线 + 淡出收缩，播完再真正移动文件
	if (!c.archived) el.classList.add("is-archiving");
	try {
		await new Promise((r) => setTimeout(r, c.archived ? 0 : 320));
		await dida.setMemoArchived(c.rel, !c.archived);
	} catch (e) {
		el.classList.remove("is-archiving", "is-busy");
		await appAlert(`操作失败：${e instanceof Error ? e.message : String(e)}`);
		return;
	}
	await refresh();
}

function buildCard(c: MemoCard): HTMLElement {
	const el = document.createElement("div");
	el.className = "memo-card" + (c.archived ? " is-archived" : "");
	el.style.setProperty("--memo-color", c.color);
	el.innerHTML = `
		<button class="memo-check${c.archived ? " is-on" : ""}" title="${c.archived ? "恢复便签" : "归档便签"}"></button>
		<div class="t"></div>
		<div class="p"></div>
		<div class="foot">
			<span>${fmtTime(c.mtime)}</span>
			<span class="sp"></span>
			${c.archived ? "" : '<a data-act="rename">改名</a>'}
			<a data-act="delete">删除</a>
		</div>`;
	const tEl = el.querySelector(".t") as HTMLElement;
	tEl.textContent = c.title;
	// 状态徽标：无 status 的旧便签按默认「进行中」显示；点击徽标可改状态（写回 frontmatter）
	const status = c.status || "进行中";
	const badge = document.createElement("span");
	badge.className = "status-badge status-" + statusClassOf(status);
	badge.textContent = status;
	badge.title = "点击修改状态";
	badge.style.cursor = "pointer";
	badge.addEventListener("click", (e) => {
		e.stopPropagation();
		openStatusMenu(c, status, badge);
	});
	tEl.appendChild(badge);
	(el.querySelector(".p") as HTMLElement).textContent = c.preview;
	(el.querySelector(".memo-check") as HTMLElement).addEventListener("click", (e) => {
		e.stopPropagation();
		void toggleArchived(c, el);
	});
	el.addEventListener("click", (e) => {
		const act = (e.target as HTMLElement).dataset?.act;
		if (act === "rename") return void renameMemo(c);
		if (act === "delete") return void deleteMemo(c);
		void dida.showFloat(c.rel);
	});
	return el;
}

function buildArchivedBar(count: number): HTMLElement {
	const bar = document.createElement("div");
	bar.className = "archived-bar" + (archivedCollapsed ? "" : " is-open");
	bar.innerHTML = `<span class="ab-arrow">▸</span> 已归档（${count}）`;
	bar.addEventListener("click", () => {
		archivedCollapsed = !archivedCollapsed;
		localStorage.setItem("dida.archivedCollapsed", archivedCollapsed ? "1" : "0");
		render();
	});
	return bar;
}

function render(): void {
	const grid = $("grid");
	grid.innerHTML = "";
	const active = cards.filter((c) => !c.archived);
	const archived = cards.filter((c) => c.archived);
	$("empty").style.display = cards.length === 0 ? "" : "none";
	if (cards.length === 0) {
		$("empty").textContent = "还没有便签，点击右上角新建";
	} else if (active.length === 0) {
		$("empty").style.display = "";
		$("empty").textContent = "没有未归档的便签";
	}
	for (const c of active) grid.appendChild(buildCard(c));
	if (archived.length > 0) {
		grid.appendChild(buildArchivedBar(archived.length));
		if (!archivedCollapsed) for (const c of archived) grid.appendChild(buildCard(c));
	}
}

async function renameMemo(c: MemoCard): Promise<void> {
	const name = await appPrompt("新的便签名称：", c.title);
	if (!name || name === c.title) return;
	const dir = c.rel.slice(0, c.rel.lastIndexOf("/") + 1);
	const newRel = dir + name.replace(/[\\/:*?"<>|]/g, "-") + ".md";
	try {
		await dida.renameFile(c.rel, newRel);
		await refresh();
	} catch (e) {
		await appAlert(`改名失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

async function deleteMemo(c: MemoCard): Promise<void> {
	if (!(await appConfirm(`确定删除「${c.title}」？文件将从磁盘移除。`))) return;
	try {
		await dida.deleteFile(c.rel);
		await refresh();
	} catch (e) {
		await appAlert(`删除失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

// ---------- 便签状态（点击卡片徽标改状态，写回 frontmatter status） ----------

/** 替换/插入 frontmatter 的 status 行，保留其他键与正文（无 frontmatter 则前置一个） */
function replaceFmStatus(content: string, status: string): string {
	const crlf = content.includes("\r\n");
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	if (lines[0] && lines[0].trim() === "---") {
		const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		if (end > 0) {
			const out: string[] = [];
			let wrote = false;
			for (let i = 0; i < end; i++) {
				const m = lines[i].match(/^(\w+):\s*(.*)$/);
				if (m && m[1] === "status") {
					if (!wrote) { out.push(`status: ${status}`); wrote = true; }
					continue; // 跳过其余旧 status 行（去重）
				}
				out.push(lines[i]);
			}
			if (!wrote) out.push(`status: ${status}`); // frontmatter 里还没有 status → 闭 --- 前补上
			out.push(...lines.slice(end)); // 闭 --- + 正文原样
			const res = out.join("\n");
			return crlf ? res.replace(/\n/g, "\r\n") : res;
		}
	}
	return `---\nstatus: ${status}\n---\n` + content;
}

async function setStatus(c: MemoCard, status: string): Promise<void> {
	try {
		const content = await dida.readFile(c.rel);
		await dida.writeFile(c.rel, replaceFmStatus(content, status));
		await refresh();
	} catch (e) {
		await appAlert(`状态保存失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

function closeStatusMenu(): void {
	document.getElementById("statusMenu")?.remove();
}

/** 在徽标下方弹出四态选择菜单 */
function openStatusMenu(c: MemoCard, current: string, anchor: HTMLElement): void {
	closeStatusMenu();
	const menu = document.createElement("div");
	menu.className = "status-menu";
	menu.id = "statusMenu";
	for (const s of MEMO_STATUSES) {
		const item = document.createElement("div");
		item.className = "status-menu-item" + (s === current ? " active" : "");
		item.textContent = s;
		item.addEventListener("click", (e) => {
			e.stopPropagation();
			closeStatusMenu();
			if (s !== current) void setStatus(c, s);
		});
		menu.appendChild(item);
	}
	document.body.appendChild(menu);
	const rect = anchor.getBoundingClientRect();
	menu.style.left = Math.min(rect.left, window.innerWidth - 120) + "px";
	menu.style.top = rect.bottom + 4 + "px";
	// 点外部 / 滚动时关闭
	setTimeout(() => {
		document.addEventListener("click", closeStatusMenu, { once: true });
		window.addEventListener("scroll", closeStatusMenu, { once: true });
	}, 0);
}

async function refreshDirs(): Promise<void> {
	const dirs = await dida.listDirs();
	const sel = $("newDir") as HTMLSelectElement;
	sel.innerHTML = "";
	for (const d of dirs) {
		const opt = document.createElement("option");
		opt.value = d;
		opt.textContent = d === "" ? "（根目录）" : d + "/";
		sel.appendChild(opt);
	}
}

async function createMemo(): Promise<void> {
	const name = ($("newName") as HTMLInputElement).value.trim();
	if (!name) return void appAlert("请先填便签名称");
	const dir = ($("newDir") as HTMLSelectElement).value;
	const rel = (dir ? dir + "/" : "") + name.replace(/[\\/:*?"<>|]/g, "-") + ".md";
	// 初始化属性：创建时间 + 任务状态（计划完成时间由日历/弹层后续设置）
	const content = `---\ncreated: ${todayStr()}\nstatus: 进行中\n---\n`;
	try {
		await dida.createFile(rel, content);
		($("newName") as HTMLInputElement).value = "";
		$("newPanel").classList.remove("open");
		await refresh(); // 先刷新列表，浮窗失败也不影响列表
		await dida.showFloat(rel);
	} catch (e) {
		await appAlert(`创建失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

// ---------- 主题（深色/浅色/跟随系统） ----------

let currentTheme = "system";

function resolveTheme(theme: string): "dark" | "light" {
	if (theme === "dark" || theme === "light") return theme;
	return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** 应用主题：写 <html data-theme>，CSS 变量随 [data-theme="dark"] 切换 */
function applyTheme(theme: string): void {
	currentTheme = theme;
	document.documentElement.dataset.theme = resolveTheme(theme);
}

async function initSettings(): Promise<void> {
	const s = await dida.getSettings();
	$("rootPath").textContent = s.dataRoot;
	$("rootPath").title = s.dataRoot;
	$("setRoot").textContent = s.dataRoot;
	$("setRoot").title = s.dataRoot;
	renderRootHistory(s.dataRoot, s.dataRootHistory || []);
	($("setHotkey") as HTMLInputElement).value = s.globalToggleHotkey ?? "";
	($("setNewHotkey") as HTMLInputElement).value = s.globalNewMemoHotkey ?? "";
	const theme = s.theme ?? "system";
	($("setTheme") as HTMLSelectElement).value = theme;
	applyTheme(theme);
}

/** 历史路径行构建（设置面板与顶部下拉共用）：点路径切换，× 移出列表（不动文件夹） */
function buildHistoryRow(p: string, current: string): HTMLElement {
	const row = document.createElement("div");
	row.className = "rh-row" + (p === current ? " is-current" : "");
	const path = document.createElement("span");
	path.className = "rh-path";
	path.textContent = p;
	path.title = p;
	path.onclick = () => void switchRoot(p);
	const del = document.createElement("button");
	del.className = "rh-del";
	del.textContent = "×";
	del.title = "从列表移除（不删除文件夹）";
	del.onclick = () => void removeRootFromHistory(p);
	row.appendChild(path);
	row.appendChild(del);
	return row;
}

/** 数据根目录历史列表（设置面板内） */
function renderRootHistory(current: string, history: string[]): void {
	const box = $("rootHistory");
	box.innerHTML = "";
	if (history.length === 0) {
		const empty = document.createElement("div");
		empty.className = "rh-empty";
		empty.textContent = "（暂无历史路径，「更改…」选择后会自动记录）";
		box.appendChild(empty);
		return;
	}
	for (const p of history) box.appendChild(buildHistoryRow(p, current));
}

/** 顶部路径下拉：与设置面板同一数据源，就地切换 */
async function renderRootDropdown(): Promise<void> {
	const s = await dida.getSettings();
	const box = $("rootDropdown");
	box.innerHTML = "";
	for (const p of s.dataRootHistory || []) box.appendChild(buildHistoryRow(p, s.dataRoot));
	const browse = document.createElement("button");
	browse.className = "rh-browse";
	browse.textContent = "📂 浏览其他文件夹…";
	browse.onclick = () =>
		void (async () => {
			$("rootDropdown").classList.remove("open");
			const root = await dida.chooseRoot();
			if (root) await afterRootChanged();
		})();
	box.appendChild(browse);
}

/** 根目录变化后的统一刷新：头部/设置显示 + 两处历史列表 */
async function afterRootChanged(): Promise<void> {
	const s = await dida.getSettings();
	$("rootPath").textContent = s.dataRoot;
	$("rootPath").title = s.dataRoot;
	$("setRoot").textContent = s.dataRoot;
	$("setRoot").title = s.dataRoot;
	renderRootHistory(s.dataRoot, s.dataRootHistory || []);
	void renderRootDropdown();
}

/** 切换到历史路径：后端校验文件夹存在并重启监视；files-changed 事件会触发列表与日历刷新 */
async function switchRoot(path: string): Promise<void> {
	try {
		const s = await dida.setRoot(path);
		$("rootDropdown").classList.remove("open");
		$("rootPath").textContent = s.dataRoot;
		$("rootPath").title = s.dataRoot;
		$("setRoot").textContent = s.dataRoot;
		$("setRoot").title = s.dataRoot;
		renderRootHistory(s.dataRoot, s.dataRootHistory || []);
		void renderRootDropdown();
	} catch (e) {
		await appAlert(`切换失败：${e instanceof Error ? e.message : String(e)}\n可从列表移除该路径。`);
	}
}

async function removeRootFromHistory(path: string): Promise<void> {
	const s = await dida.getSettings();
	const next = (s.dataRootHistory || []).filter((p) => p !== path);
	const updated = await dida.setSettings({ dataRootHistory: next });
	renderRootHistory(updated.dataRoot, updated.dataRootHistory || []);
	void renderRootDropdown();
}

/** 快捷键录入框：只响应按键组合，不支持打字。Backspace/Delete 清空。 */
function bindHotkeyCapture(input: HTMLInputElement): void {
	input.readOnly = true;
	input.placeholder = "点击后按下组合键（如 Alt+Shift+N），Backspace 清除";
	input.addEventListener("keydown", (e) => {
		e.preventDefault();
		e.stopPropagation();
		if (e.key === "Backspace" || e.key === "Delete") {
			input.value = "";
			return;
		}
		if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
		const parts: string[] = [];
		if (e.ctrlKey) parts.push("Ctrl");
		if (e.altKey) parts.push("Alt");
		if (e.shiftKey) parts.push("Shift");
		if (e.metaKey) parts.push("Super");
		let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
		if (key === " ") key = "Space";
		if (key.startsWith("Arrow")) key = key.slice(5);
		parts.push(key);
		input.value = parts.join("+");
	});
}

// ---------- 页签切换 ----------

function switchTab(tab: string): void {
	document.querySelectorAll<HTMLButtonElement>("#tabs button").forEach((b) => {
		b.classList.toggle("active", b.dataset.tab === tab);
	});
	document.querySelectorAll<HTMLElement>(".view").forEach((v) => {
		v.classList.toggle("active", v.id === `view-${tab}`);
	});
}

function bind(): void {
	document.querySelectorAll<HTMLButtonElement>("#tabs button").forEach((b) => {
		b.addEventListener("click", () => switchTab(b.dataset.tab || "memos"));
	});
	bindHotkeyCapture($("setHotkey") as HTMLInputElement);
	bindHotkeyCapture($("setNewHotkey") as HTMLInputElement);
	$("btnNew").addEventListener("click", async () => {
		$("settingsPanel").classList.remove("open");
		$("newPanel").classList.toggle("open");
		if ($("newPanel").classList.contains("open")) {
			await refreshDirs();
			($("newName") as HTMLInputElement).focus();
		}
	});
	$("btnCreate").addEventListener("click", () => void createMemo());
	$("btnOpenRoot").addEventListener("click", () => void dida.openRoot());
	$("newName").addEventListener("keydown", (e) => {
		if (e.key === "Enter") void createMemo();
	});
	$("btnToggleFloats").addEventListener("click", () => void dida.toggleFloats());
	$("btnSettings").addEventListener("click", () => {
		$("newPanel").classList.remove("open");
		$("settingsPanel").classList.toggle("open");
	});
	$("btnChooseRoot").addEventListener("click", async () => {
		const root = await dida.chooseRoot();
		if (root) await initSettings();
	});
	// 顶部路径点击 → 就地弹出历史下拉（切换/移除/浏览新文件夹）
	$("rootPath").addEventListener("click", () => {
		const dd = $("rootDropdown");
		const willOpen = !dd.classList.contains("open");
		$("newPanel").classList.remove("open");
		$("settingsPanel").classList.remove("open");
		if (willOpen) void renderRootDropdown();
		dd.classList.toggle("open", willOpen);
	});
	// 点下拉/路径以外任意处关闭下拉
	document.addEventListener("mousedown", (e) => {
		const dd = $("rootDropdown");
		if (!dd.classList.contains("open")) return;
		const t = e.target as HTMLElement;
		if (t.closest("#rootDropdown") || t.closest("#rootPath")) return;
		dd.classList.remove("open");
	});
	$("btnSaveHotkey").addEventListener("click", async () => {
		const acc = ($("setHotkey") as HTMLInputElement).value.trim();
		await dida.setSettings({ globalToggleHotkey: acc });
		window.alert(acc ? `全局快捷键已保存为 ${acc}，立即生效` : "全局快捷键已清空");
	});
	$("btnSaveNewHotkey").addEventListener("click", async () => {
		const acc = ($("setNewHotkey") as HTMLInputElement).value.trim();
		await dida.setSettings({ globalNewMemoHotkey: acc });
		window.alert(acc ? `快捷新建便签已保存为 ${acc}，立即生效` : "快捷新建便签已停用");
	});
	// 外观主题：切换后立即生效并存入设置
	$("setTheme").addEventListener("change", async () => {
		const theme = ($("setTheme") as HTMLSelectElement).value;
		applyTheme(theme);
		await dida.setSettings({ theme });
	});
	// 跟随系统模式下，系统深浅切换时实时跟随
	window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
		if (currentTheme === "system") applyTheme("system");
	});
	// 外部/浮窗改动 → 防抖刷新（便签列表 + 任务索引）
	dida.onFilesChanged(() => {
		if (refreshTimer) clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => {
			void refresh();
			taskIndex.scheduleRebuild();
		}, 300);
	});
	dida.onNotify((msg) => window.alert(msg));
}

const taskIndex = new TaskIndexFs();

void (async () => {
	bind();
	// 版本号显示在系统窗口标题栏（跟随 tauri.conf.json 的 version）。
	// 注意：Tauri 里 document.title 不会同步到系统标题栏，必须用窗口 API setTitle。
	try {
		await getCurrentWindow().setTitle("DIDA v" + (await getVersion()));
	} catch { /* 读取失败忽略 */ }
	await initSettings();
	await refresh();
	await taskIndex.build();
	new CalendarView(document.getElementById("view-calendar")!, taskIndex).start();
})();
