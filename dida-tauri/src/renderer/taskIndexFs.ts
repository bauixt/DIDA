/**
 * 任务索引器（fs 版，自插件 taskIndex.ts 平移）：
 * 扫描数据根目录全部 .md 的 Tasks 语法任务行，按日期索引；
 * 写操作 = 行级精确改写（校验行内容未被外部改动，防错位写坏文件）。
 */
import { parseTaskLine, serializeTask } from "../shared/taskParser";
import type { TaskItem } from "../shared/types";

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

	/** 校验行内容未被外部改动（防止行号错位写坏文件） */
	private lineMatches(line: string | undefined, task: TaskItem): boolean {
		if (line === undefined) return false;
		// 完成态可能已被外部改过，退化为校验任务标题存在
		return line.includes(task.title) || line === serializeTask(task);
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

	/** 任务卡片（文件名 = 任务名）改标题时同步改文件名，返回新路径；非卡片式任务返回 null */
	async renameCardFileIfMatches(task: TaskItem, newTitle: string): Promise<string | null> {
		const base = task.filePath.slice(task.filePath.lastIndexOf("/") + 1);
		if (base !== task.title + ".md") return null;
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
}
