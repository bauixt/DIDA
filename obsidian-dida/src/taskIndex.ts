/**
 * 任务索引器：全库扫描 Tasks 语法的任务行，维护缓存并按日期索引。
 * 监听 vault 变更，防抖增量重建；变更后通知订阅者刷新视图。
 */
import { App, TFile } from "obsidian";
import { TaskItem } from "./types";
import { parseTaskLine, serializeTask } from "./taskParser";

export class TaskIndex {
	private app: App;
	private tasks: TaskItem[] = [];
	private byDate = new Map<string, TaskItem[]>();
	private listeners: (() => void)[] = [];
	private rebuildTimer: number | null = null;

	constructor(app: App) {
		this.app = app;
	}

	/** 启动时全量构建 */
	async build(): Promise<void> {
		const files = this.app.vault.getMarkdownFiles();
		const all: TaskItem[] = [];
		for (const file of files) {
			all.push(...(await this.parseFile(file)));
		}
		this.commit(all);
	}

	/** 注册 vault 监听（由 Plugin.registerEvent 管理生命周期） */
	onVaultEvent(): void {
		this.scheduleRebuild();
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

	private scheduleRebuild(): void {
		if (this.rebuildTimer !== null) window.clearTimeout(this.rebuildTimer);
		this.rebuildTimer = window.setTimeout(() => {
			this.rebuildTimer = null;
			void this.build();
		}, 300);
	}

	private async parseFile(file: TFile): Promise<TaskItem[]> {
		const content = await this.app.vault.cachedRead(file);
		const listName = file.parent?.name || "Inbox";
		const result: TaskItem[] = [];
		const lines = content.split("\n");
		for (let i = 0; i < lines.length; i++) {
			const t = parseTaskLine(lines[i], file.path, i, listName);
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

	/** 列表（文件夹）清单 */
	getLists(): string[] {
		const set = new Set<string>();
		for (const t of this.tasks) set.add(t.listName);
		return [...set].sort();
	}

	// ---------- 写操作：行级精确改写 ----------

	private async readLines(filePath: string): Promise<{ file: TFile; lines: string[] } | null> {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) return null;
		const content = await this.app.vault.read(file);
		return { file, lines: content.split("\n") };
	}

	/** 校验行内容未被外部改动（防止行号错位写坏文件） */
	private lineMatches(line: string | undefined, task: TaskItem): boolean {
		if (line === undefined) return false;
		const expected = serializeTask(task);
		// 完成态可能已被外部改过，退化为校验任务标题存在
		return line.includes(task.title) || line === expected;
	}

	/** 切换完成状态 */
	async toggleDone(task: TaskItem, toggledLine: string): Promise<boolean> {
		const r = await this.readLines(task.filePath);
		if (!r || !this.lineMatches(r.lines[task.lineIndex], task)) return false;
		r.lines[task.lineIndex] = toggledLine;
		await this.app.vault.modify(r.file, r.lines.join("\n"));
		this.scheduleRebuild();
		return true;
	}

	/** 更新整行（标题/日期/时段编辑后序列化回写） */
	async updateTask(task: TaskItem, newLine: string): Promise<boolean> {
		const r = await this.readLines(task.filePath);
		if (!r || !this.lineMatches(r.lines[task.lineIndex], task)) return false;
		r.lines[task.lineIndex] = newLine;
		await this.app.vault.modify(r.file, r.lines.join("\n"));
		this.scheduleRebuild();
		return true;
	}

	/** 拖拽改期：仅替换 📅 字段 */
	async reschedule(task: TaskItem, newDueDate: string, newLine: string): Promise<boolean> {
		const r = await this.readLines(task.filePath);
		if (!r || !this.lineMatches(r.lines[task.lineIndex], task)) return false;
		r.lines[task.lineIndex] = newLine;
		await this.app.vault.modify(r.file, r.lines.join("\n"));
		this.scheduleRebuild();
		return true;
	}

	/** 快速新建：追加一行到收件箱文件（不存在则创建） */
	async createTask(title: string, dueDate: string, inboxFile: string, line: string): Promise<void> {
		const existing = this.app.vault.getAbstractFileByPath(inboxFile);
		if (existing instanceof TFile) {
			const content = await this.app.vault.read(existing);
			const base = content.trim().length === 0 ? "" : content.replace(/\n?$/, "\n");
			await this.app.vault.modify(existing, base + line + "\n");
		} else {
			await this.app.vault.create(inboxFile, line + "\n");
		}
		this.scheduleRebuild();
	}
}
