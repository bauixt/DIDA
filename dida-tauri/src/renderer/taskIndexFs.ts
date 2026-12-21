/**
 * 任务索引器（fs 版，自插件 taskIndex.ts 平移）：
 * 扫描数据根目录全部 .md 的 Tasks 语法任务行，按日期索引；
 * 写操作 = 行级精确改写（校验行内容未被外部改动，防错位写坏文件）。
 */
import { parseTaskLine } from "../shared/taskParser";
import { MEMO_STATUSES, todayStr } from "../shared/types";
import type { MemoStatus, TaskItem } from "../shared/types";

/** 解析便签 frontmatter 的任务属性，生成「便签任务」；无 due 返回 null。
 *  与 memo.rs / float.ts 的 frontmatter 字段约定保持一致（改动需两边对齐）。 */
export function parseMemoTask(rel: string, content: string): TaskItem | null {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	if (!lines[0] || lines[0].trim() !== "---") return null;
	const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
	if (end < 0) return null;
	let due = "";
	let time = "";
	let status = "";
	for (let i = 1; i < end; i++) {
		const m = lines[i].match(/^(\w+):\s*(.*)$/);
		if (!m) continue;
		const v = m[2].trim().replace(/^["']|["']$/g, "");
		if (m[1] === "due") due = v;
		else if (m[1] === "time") time = v;
		else if (m[1] === "status") status = v;
	}
	if (!due) return null;
	// 时间段 "HH:mm-HH:mm" → start/end
	let startTime: string | null = null;
	let endTime: string | null = null;
	const tm = /^(\d{1,2}:\d{2})\s*[-–—~]\s*(\d{1,2}:\d{2})$/.exec(time.trim());
	if (tm) {
		startTime = tm[1];
		endTime = tm[2];
	}
	const valid: MemoStatus = MEMO_STATUSES.includes(status as MemoStatus)
		? (status as MemoStatus)
		: "进行中";
	const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
	const listName = dir ? dir.slice(dir.lastIndexOf("/") + 1) : "Inbox";
	const title = rel.slice(rel.lastIndexOf("/") + 1).replace(/\.md$/i, "");
	return {
		id: `${rel}#memo`,
		filePath: rel,
		lineIndex: -1,
		title,
		done: valid === "已完成",
		status: valid,
		dueDate: due,
		startTime,
		endTime,
		completionDate: null,
		listName,
		rawLine: "",
		kind: "memo",
	};
}

/** 读 frontmatter 的 due/time/status（空串 = 未设置） */
function readMemoMeta(content: string): { due: string; time: string; status: string } {
	const out = { due: "", time: "", status: "" };
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	if (!lines[0] || lines[0].trim() !== "---") return out;
	const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
	if (end < 0) return out;
	for (let i = 1; i < end; i++) {
		const m = lines[i].match(/^(\w+):\s*(.*)$/);
		if (!m) continue;
		const v = m[2].trim().replace(/^["']|["']$/g, "");
		if (m[1] === "due") out.due = v;
		else if (m[1] === "time") out.time = v;
		else if (m[1] === "status") out.status = v;
	}
	return out;
}

/** 重写 frontmatter 的 due/time/status（保留 color/opacity/created 与未知键；空串=删除）。
 *  与 memo.rs 的 set_meta 行为一致（改动需两边对齐）。
 *  newBody 提供时同时替换 frontmatter 之后的正文；不提供则保留原正文。 */
function setMemoMeta(content: string, due: string, time: string, status: string, newBody?: string): string {
	const crlf = content.includes("\r\n");
	const nl = crlf ? "\r\n" : "\n";
	const norm = content.replace(/\r\n/g, "\n");
	const lines = norm.split("\n");
	let fmEnd = -1;
	if (lines[0] && lines[0].trim() === "---") {
		const e = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		if (e > 0) fmEnd = e;
	}
	if (fmEnd < 0) {
		// 无 frontmatter：前置新建（正常便签任务不会走到这，仅兜底）
		const fm = ["---"];
		if (due) fm.push(`due: ${due}`);
		if (time) fm.push(`time: ${time}`);
		if (status) fm.push(`status: ${status}`);
		fm.push("---");
		return fm.join(nl) + nl + norm;
	}
	const kept: string[] = [];
	for (let i = 1; i < fmEnd; i++) {
		const m = lines[i].match(/^(\w+):\s*(.*)$/);
		if (!m) {
			kept.push(lines[i]);
			continue;
		}
		if (m[1] !== "due" && m[1] !== "time" && m[1] !== "status") kept.push(lines[i]);
	}
	const fm = ["---", ...kept];
	if (due) fm.push(`due: ${due}`);
	if (time) fm.push(`time: ${time}`);
	if (status) fm.push(`status: ${status}`);
	fm.push("---");
	const body =
		newBody !== undefined
			? newBody.replace(/\r\n/g, "\n").replace(/\n+$/, "")
			: lines.slice(fmEnd + 1).join("\n");
	const result = fm.join("\n") + "\n" + body;
	return crlf ? result.replace(/\n/g, "\r\n") : result;
}

export class TaskIndexFs {
	private tasks: TaskItem[] = [];
	private byDate = new Map<string, TaskItem[]>();
	private listeners: (() => void)[] = [];
	private rebuildTimer: ReturnType<typeof setTimeout> | null = null;

	/** 全量重建：扫描所有 md 文件 */
	async build(): Promise<void> {
		const files = await dida.listFiles();
		const all: TaskItem[] = [];
		for (const f of files) {
			try {
				all.push(...this.parseFile(f.rel, await dida.readFile(f.rel)));
			} catch {
				/* 文件刚好被删，跳过 */
			}
		}
		this.commit(all);
	}

	onChange(listener: () => void): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((l) => l !== listener);
		};
	}

	private notify(): void {
		for (const l of this.listeners) l();
	}

	/** 文件变更 → 防抖重建（渲染层调用） */
	scheduleRebuild(): void {
		if (this.rebuildTimer !== null) clearTimeout(this.rebuildTimer);
		this.rebuildTimer = setTimeout(() => {
			this.rebuildTimer = null;
			void this.build();
		}, 300);
	}

	/** listName = 上级文件夹名，根目录文件为 Inbox */
	private parseFile(rel: string, content: string): TaskItem[] {
		const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
		const listName = dir ? dir.slice(dir.lastIndexOf("/") + 1) : "Inbox";
		const result: TaskItem[] = [];
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		for (let i = 0; i < lines.length; i++) {
			const t = parseTaskLine(lines[i], rel, i, listName);
			if (t && t.dueDate) result.push(t); // 无日期的任务不进日历
		}
		// 便签任务：frontmatter 带 due 的便签作为整体任务进日历
		const memo = parseMemoTask(rel, content);
		if (memo) result.push(memo);
		return result;
	}

	private commit(tasks: TaskItem[]): void {
		this.tasks = tasks;
		this.byDate.clear();
		for (const t of tasks) {
			const arr = this.byDate.get(t.dueDate!) || [];
			arr.push(t);
			this.byDate.set(t.dueDate!, arr);
		}
		this.notify();
	}

	getTasksForDate(date: string): TaskItem[] {
		return this.byDate.get(date) || [];
	}

	getAllTasks(): TaskItem[] {
		return this.tasks;
	}

	// ---------- 写操作：行级精确改写 ----------

	/** 行级写保护（2026-11-11 收紧为强校验）：
	 *  文件当前行必须与解析时的原始行完全一致，否则拒绝写入。
	 *  早期宽松匹配（仅校验标题包含）在行号错位时会写错行、破坏便签正文；
	 *  严格校验把这类冲突变成显式失败（操作方提示重试），绝不静默写坏文件。 */
	private lineMatches(line: string | undefined, task: TaskItem): boolean {
		return line !== undefined && line === task.rawLine;
	}

	private async rewriteLine(
		filePath: string,
		task: TaskItem,
		newLine: string
	): Promise<boolean> {
		let content: string;
		try {
			content = await dida.readFile(filePath);
		} catch {
			return false;
		}
		const crlf = content.includes("\r\n");
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		if (!this.lineMatches(lines[task.lineIndex], task)) return false;
		lines[task.lineIndex] = newLine;
		await dida.writeFile(filePath, lines.join(crlf ? "\r\n" : "\n"));
		this.scheduleRebuild();
		return true;
	}

	/** 切换完成状态 / 更新整行 / 拖拽改期 —— 都是整行替换 */
	async updateTask(task: TaskItem, newLine: string): Promise<boolean> {
		return this.rewriteLine(task.filePath, task, newLine);
	}

	/** 便签任务属性写回（frontmatter 级）：更新 due/time/status，保留外观与其他键。
	 *  patch 未提供的字段沿用文件当前值；body 提供时同时替换正文。 */
	async updateMemoTask(
		task: TaskItem,
		patch: { due?: string; time?: string; status?: string; body?: string }
	): Promise<boolean> {
		if (task.kind !== "memo") return false;
		let content: string;
		try {
			content = await dida.readFile(task.filePath);
		} catch {
			return false;
		}
		const cur = readMemoMeta(content);
		const due = patch.due !== undefined ? patch.due : cur.due;
		const time = patch.time !== undefined ? patch.time : cur.time;
		const status = patch.status !== undefined ? patch.status : cur.status;
		const next = setMemoMeta(content, due, time, status, patch.body);
		await dida.writeFile(task.filePath, next);
		this.scheduleRebuild();
		return true;
	}

	/** 读便签正文（frontmatter 之后的内容，不含尾随换行）；非便签任务返回 null */
	async readMemoBody(task: TaskItem): Promise<string | null> {
		if (task.kind !== "memo") return null;
		let content: string;
		try {
			content = await dida.readFile(task.filePath);
		} catch {
			return null;
		}
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		if (!lines[0] || lines[0].trim() !== "---") return null;
		const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		if (end < 0) return null;
		return lines.slice(end + 1).join("\n").replace(/\n+$/, "");
	}

	/** 快速新建：任务 = 一个 md 文件（文件名 = 任务名），首行为 Tasks 语法行。
	 * 同名文件已存在时退化为追加一行（与旧收件箱行为一致）。 */
	async createTaskFile(title: string, line: string): Promise<void> {
		const safe = title.replace(/[\\/:*?"<>|]/g, "-").trim() || "未命名任务";
		const rel = safe + ".md";
		try {
			await dida.createFile(rel, line + "\n");
		} catch {
			const content = await dida.readFile(rel).catch(() => "");
			const base = content.trim().length === 0 ? "" : content.replace(/\n?$/, "\n");
			await dida.writeFile(rel, base + line + "\n");
		}
		this.scheduleRebuild();
	}

	/** 日历快速新建：便签任务（frontmatter due/time 标记日期，正文干净）。
	 *  文件名 = 任务名，同名自动加 -2 后缀。 */
	async createMemoTaskFile(
		title: string,
		due: string,
		startTime: string | null,
		endTime: string | null
	): Promise<void> {
		const safe = title.replace(/[\\/:*?"<>|]/g, "-").trim() || "未命名任务";
		const time = startTime && endTime ? `${startTime}-${endTime}` : "";
		let fm = "---\n";
		fm += `created: ${todayStr()}\n`;
		if (due) fm += `due: ${due}\n`;
		if (time) fm += `time: ${time}\n`;
		fm += `status: 进行中\n`;
		fm += "---\n";
		let rel = safe + ".md";
		let i = 2;
		while (i < 100) {
			try {
				await dida.createFile(rel, fm);
				this.scheduleRebuild();
				return;
			} catch {
				rel = `${safe}-${i}.md`;
				i++;
			}
		}
	}

	/** 文件名净化：与创建文件时的非法字符替换规则一致（`:` 等 → `-`） */
	private safeName(title: string): string {
		return title.replace(/[\\/:*?"<>|]/g, "-").trim();
	}

	/** 任务卡片（文件名 = 任务名）改标题时同步改文件名，返回新路径；非卡片式任务返回 null */
	async renameCardFileIfMatches(task: TaskItem, newTitle: string): Promise<string | null> {
		const base = task.filePath.slice(task.filePath.lastIndexOf("/") + 1);
		// 兼容标题含非法字符（如 `14:27`）被净化成 `-` 的旧文件：净化后同名也算卡片
		if (base !== task.title + ".md" && base !== this.safeName(task.title) + ".md") return null;
		const safe = newTitle.replace(/[\\/:*?"<>|]/g, "-").trim();
		if (!safe || safe === task.title) return null;
		const dir = task.filePath.slice(0, task.filePath.lastIndexOf("/") + 1);
		const newRel = dir + safe + ".md";
		try {
			await dida.renameFile(task.filePath, newRel);
			return newRel;
		} catch {
			return null;
		}
	}

	// ---------- 卡片任务正文（任务行之外的描述文字） ----------

	/** 是否卡片式任务：整个 md 文件就是这张任务卡片（文件名 = 任务名.md）。
	 *  兼容标题含非法字符被净化的旧文件（如 `14:27` → `14-27`）。 */
	isCardTask(task: TaskItem): boolean {
		const base = task.filePath.slice(task.filePath.lastIndexOf("/") + 1);
		return base === task.title + ".md" || base === this.safeName(task.title) + ".md";
	}

	/** 拆分 frontmatter，返回结束行号（无 frontmatter 返回 -1） */
	private fmEnd(lines: string[]): number {
		if (!lines[0] || lines[0].trim() !== "---") return -1;
		const e = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		return e > 0 ? e : -1;
	}

	/** 读卡片正文：除 frontmatter、除任务行外的全部文本（不含尾随换行）；非卡片或行校验失败返回 null */
	async readCardBody(task: TaskItem): Promise<string | null> {
		if (!this.isCardTask(task)) return null;
		let content: string;
		try {
			content = await dida.readFile(task.filePath);
		} catch {
			return null;
		}
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		if (lines[task.lineIndex] !== task.rawLine) return null;
		const fmEnd = this.fmEnd(lines);
		return lines
			.filter((_, i) => i !== task.lineIndex && (fmEnd < 0 || i > fmEnd))
			.join("\n")
			.replace(/\n+$/, "");
	}

	/** 写卡片：任务行整行替换 + 正文整体重写（一次落盘，行级写保护同 rewriteLine）。
	 *  正文为空 → 文件只留任务行。只应作用于卡片式任务（日历弹层已用 isCardTask 把关）。 */
	async updateCard(task: TaskItem, newLine: string, body: string): Promise<boolean> {
		if (!this.isCardTask(task)) return false;
		let content: string;
		try {
			content = await dida.readFile(task.filePath);
		} catch {
			return false;
		}
		const crlf = content.includes("\r\n");
		const nl = crlf ? "\r\n" : "\n";
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		if (!this.lineMatches(lines[task.lineIndex], task)) return false;
		// 保留 frontmatter（若有）：规范布局 = frontmatter + 任务行 + 正文
		const fmEnd = this.fmEnd(lines);
		const fmPart = fmEnd >= 0 ? lines.slice(0, fmEnd + 1).join(nl) + nl : "";
		let b = body.replace(/\r\n/g, "\n").replace(/\n+$/, "");
		if (crlf) b = b.replace(/\n/g, "\r\n");
		const text = b ? fmPart + newLine + nl + b + nl : fmPart + newLine + nl;
		await dida.writeFile(task.filePath, text);
		this.scheduleRebuild();
		return true;
	}
}
