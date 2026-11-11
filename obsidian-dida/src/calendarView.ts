/**
 * 日历视图（FR-1 月视图 + FR-2 周视图）。
 * 月历：6×7 格，任务按文件夹（清单）着色；
 * 周历：7 列时间轴 + 全天区 + 当前时间红线；
 * 支持：快速新建、勾选完成、弹层编辑、拖拽改期/改时间、隐藏已完成。
 */
import { ItemView, WorkspaceLeaf, Notice } from "obsidian";
import type DidaPlugin from "./main";
import { TaskItem, fmtDate, listColor, todayStr } from "./types";
import {
	buildTaskLine,
	serializeTask,
	toggledLine,
	withDueDate,
	withTitle,
} from "./taskParser";
import {
	HOUR_H,
	WeekBlockLayout,
	weekDates,
	layoutTimedTasks,
	droppedTimeRange,
	toHHMM,
} from "./weekLayout";

export const VIEW_TYPE_CALENDAR = "dida-calendar-view";

const MAX_CHIPS_PER_DAY = 3;
const WEEKDAY_CN = ["一", "二", "三", "四", "五", "六", "日"];

type PopupState = { task: TaskItem; x: number; y: number } | null;
type ViewMode = "month" | "week";

export class CalendarView extends ItemView {
	plugin: DidaPlugin;
	/** 当前显示的基准日期（月视图取其年月，周视图取所在周） */
	private cursor: Date;
	private mode: ViewMode;
	private showCompleted: boolean;
	private popup: PopupState = null;
	private unsubIndex: (() => void) | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: DidaPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.cursor = new Date();
		this.mode = plugin.settings.calendarMode;
		this.showCompleted = plugin.settings.showCompleted;
	}

	getViewType(): string {
		return VIEW_TYPE_CALENDAR;
	}
	getDisplayText(): string {
		return "日历";
	}
	getIcon(): string {
		return "calendar";
	}

	async onOpen(): Promise<void> {
		this.unsubIndex = this.plugin.taskIndex.onChange(() => this.render());
		// 周视图当前时间红线每分钟前移
		this.registerInterval(
			window.setInterval(() => {
				const top = `${this.nowLineTop()}px`;
				this.contentEl
					.querySelectorAll<HTMLElement>(".dida-week-nowline")
					.forEach((el) => (el.style.top = top));
			}, 60_000)
		);
		this.render();
	}

	async onClose(): Promise<void> {
		this.unsubIndex?.();
		this.unsubIndex = null;
	}

	// ---------- 渲染 ----------

	render(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("dida-calendar");

		root.createDiv({ cls: "dida-cal-toolbar" }, (bar) => {
			const nav = bar.createDiv({ cls: "dida-cal-nav" });
			const prev = nav.createEl("button", { text: "‹", cls: "dida-cal-navbtn" });
			prev.onclick = () => this.shift(-1);
			nav.createEl("span", {
				text: this.periodLabel(),
				cls: "dida-cal-monthlabel",
			}).onclick = () => this.shift(0, true);
			const next = nav.createEl("button", { text: "›", cls: "dida-cal-navbtn" });
			next.onclick = () => this.shift(1);

			const todayBtn = bar.createEl("button", { text: "今天", cls: "dida-cal-todaybtn" });
			todayBtn.onclick = () => this.shift(0, true);

			const right = bar.createDiv({ cls: "dida-cal-right" });
			const viewToggle = right.createEl("button", {
				text: this.mode === "month" ? "周" : "月",
				cls: "dida-cal-viewtoggle",
				attr: { title: this.mode === "month" ? "切换到周视图" : "切换到月视图" },
			});
			viewToggle.onclick = () => void this.toggleMode();
			const doneToggle = right.createEl("button", {
				text: this.showCompleted ? "隐藏已完成" : "显示已完成",
				cls: "dida-cal-donetoggle",
			});
			doneToggle.onclick = () => {
				this.showCompleted = !this.showCompleted;
				this.render();
			};
		});

		if (this.mode === "week") {
			this.renderWeek(root);
			this.renderPopup(root);
			return;
		}

		// 星期表头（周一起）
		root.createDiv({ cls: "dida-cal-weekdays" }, (row) => {
			const order = this.plugin.settings.weekStart === 1
				? WEEKDAY_CN
				: [...WEEKDAY_CN.slice(6), ...WEEKDAY_CN.slice(0, 6)];
			for (const w of order) row.createDiv({ text: w, cls: "dida-cal-weekday" });
		});

		const grid = root.createDiv({ cls: "dida-cal-grid" });
		// 月视图只取 cursor 的年月，首格偏移按当月 1 日计算
		const firstOfMonth = new Date(this.cursor.getFullYear(), this.cursor.getMonth(), 1);
		const firstOffset =
			((firstOfMonth.getDay() + 7 - this.plugin.settings.weekStart) % 7);
		const start = new Date(firstOfMonth);
		start.setDate(1 - firstOffset);
		const today = todayStr();

		for (let i = 0; i < 42; i++) {
			const date = new Date(start);
			date.setDate(start.getDate() + i);
			const dateStr = fmtDate(date);
			const isCurrentMonth = date.getMonth() === this.cursor.getMonth();
			grid.createDiv(
				{
					cls:
						"dida-cal-day" +
						(isCurrentMonth ? "" : " is-other-month") +
						(dateStr === today ? " is-today" : ""),
					attr: { "data-date": dateStr },
				},
				(cell) => {
					cell.createDiv({
						text: String(date.getDate()),
						cls: "dida-cal-daynum" + (dateStr === today ? " is-today-num" : ""),
					});
					this.renderDayTasks(cell, dateStr);
					this.attachCellInteractions(cell, dateStr);
				}
			);
		}

		this.renderPopup(root);
	}

	/** 工具条中部标签：月视图显年月，周视图显日期范围 */
	private periodLabel(): string {
		if (this.mode === "month") {
			return `${this.cursor.getFullYear()}年${this.cursor.getMonth() + 1}月`;
		}
		const dates = weekDates(this.cursor, this.plugin.settings.weekStart);
		const s = new Date(dates[0] + "T00:00:00");
		const e = new Date(dates[6] + "T00:00:00");
		return `${s.getMonth() + 1}月${s.getDate()}日 - ${e.getMonth() + 1}月${e.getDate()}日`;
	}

	private shift(delta: number, resetToToday = false): void {
		if (resetToToday) {
			this.cursor = new Date();
		} else if (this.mode === "month") {
			this.cursor = new Date(this.cursor.getFullYear(), this.cursor.getMonth() + delta, 1);
		} else {
			this.cursor = new Date(
				this.cursor.getFullYear(),
				this.cursor.getMonth(),
				this.cursor.getDate() + 7 * delta
			);
		}
		this.render();
	}

	private async toggleMode(): Promise<void> {
		this.mode = this.mode === "month" ? "week" : "month";
		this.plugin.settings.calendarMode = this.mode;
		await this.plugin.saveSettings();
		this.render();
	}

	private renderDayTasks(cell: HTMLElement, dateStr: string): void {
		let tasks = this.plugin.taskIndex.getTasksForDate(dateStr);
		if (!this.showCompleted) tasks = tasks.filter((t) => !t.done);
		// 排序：未完成在前，定时任务按时间排
		tasks = [...tasks].sort((a, b) => {
			if (a.done !== b.done) return a.done ? 1 : -1;
			return (a.startTime || "99:99").localeCompare(b.startTime || "99:99");
		});

		const visible = tasks.slice(0, MAX_CHIPS_PER_DAY);
		const hidden = tasks.length - visible.length;
		for (const task of visible) this.renderChip(cell, task);
		if (hidden > 0) {
			cell.createDiv({
				text: `+${hidden}`,
				cls: "dida-cal-more",
				attr: { "aria-label": "更多任务" },
			});
		}
	}

	private renderChip(cell: HTMLElement, task: TaskItem): void {
		const color = listColor(task.listName);
		const chip = cell.createDiv({
			cls: "dida-cal-chip" + (task.done ? " is-done" : ""),
			attr: {
				draggable: "true",
				"data-task-id": task.id,
				"data-list": task.listName,
			},
		});
		chip.style.setProperty("--list-color", color);

		// 完成圆圈（F7）
		const circle = chip.createDiv({ cls: "dida-cal-circle", attr: { "aria-label": "完成" } });
		circle.onclick = (e) => {
			e.stopPropagation();
			void this.toggleTask(task);
		};

		const timeLabel = task.startTime ? `${task.startTime} ` : "";
		chip.createSpan({
			text: timeLabel + task.title,
			cls: "dida-cal-chiptitle",
			attr: { title: task.title },
		});

		// 点击 → 编辑弹层（F6）
		chip.onclick = (e) => {
			e.stopPropagation();
			const rect = this.contentEl.getBoundingClientRect();
			this.popup = { task, x: e.clientX - rect.left, y: e.clientY - rect.top };
			this.render();
		};

		// 拖拽改期（F8）
		chip.ondragstart = (e) => {
			e.dataTransfer?.setData("text/dida-task-id", task.id);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
		};
	}

	private attachCellInteractions(cell: HTMLElement, dateStr: string): void {
		cell.onclick = (e) => {
			// 仅点击空白区域触发快速新建（F5）
			if (e.target !== cell && !(e.target as HTMLElement).classList.contains("dida-cal-daynum"))
				return;
			this.openQuickAdd(cell, dateStr);
		};

		cell.ondragover = (e) => {
			if (e.dataTransfer?.types.includes("text/dida-task-id")) {
				e.preventDefault();
				cell.addClass("is-drop-target");
			}
		};
		cell.ondragleave = () => cell.removeClass("is-drop-target");
		cell.ondrop = (e) => {
			e.preventDefault();
			cell.removeClass("is-drop-target");
			const taskId = e.dataTransfer?.getData("text/dida-task-id");
			if (!taskId) return;
			const task = this.plugin.taskIndex
				.getAllTasks()
				.find((t) => t.id === taskId);
			if (task && task.dueDate !== dateStr) {
				void this.plugin.taskIndex.reschedule(
					task,
					dateStr,
					withDueDate(this.rawLineOf(task), dateStr)
				);
			}
		};
	}

	/** 从索引重建任务原始行（用于字段级改写） */
	private rawLineOf(task: TaskItem): string {
		return serializeTask(task);
	}

	// ---------- 快速新建（F5） ----------

	private openQuickAdd(cell: HTMLElement, dateStr: string): void {
		cell.querySelector(".dida-cal-quickadd")?.remove();
		const box = cell.createDiv({ cls: "dida-cal-quickadd" });
		const input = box.createEl("input", {
			attr: { placeholder: "添加任务，回车保存", autofocus: "true" },
		});
		input.focus();

		let committed = false;
		const commit = async () => {
			if (committed) return;
			committed = true;
			const title = input.value.trim();
			if (title) {
				await this.plugin.taskIndex.createTask(
					title,
					dateStr,
					this.plugin.settings.taskInboxFile,
					buildTaskLine(title, dateStr)
				);
			} else {
				box.remove();
			}
		};
		input.onkeydown = (e) => {
			if (e.key === "Enter") void commit();
			if (e.key === "Escape") {
				committed = true;
				box.remove();
			}
			e.stopPropagation();
		};
		input.onblur = () => void commit();
	}

	// ---------- 弹层编辑（F6/F7） ----------

	private renderPopup(root: HTMLElement): void {
		if (!this.popup) return;
		const { task, x, y } = this.popup;

		const overlay = root.createDiv({ cls: "dida-cal-popup-overlay" });
		overlay.onclick = () => {
			this.popup = null;
			this.render();
		};

		const card = overlay.createDiv({ cls: "dida-cal-popup" });
		const width = 280;
		card.style.left = `${Math.max(8, Math.min(x, root.clientWidth - width - 8))}px`;
		card.style.top = `${Math.max(8, y - 20)}px`;

		card.createDiv({ cls: "dida-cal-popup-list", text: `📁 ${task.listName}` });

		const titleRow = card.createDiv({ cls: "dida-cal-popup-row" });
		const circle = titleRow.createDiv({
			cls: "dida-cal-circle" + (task.done ? " is-checked" : ""),
		});
		circle.onclick = () => {
			// 切换完成后任务行变化，弹层数据已过期，直接关闭避免回写旧状态
			this.popup = null;
			void this.toggleTask(task);
		};
		const titleInput = titleRow.createEl("input", {
			cls: "dida-cal-popup-title",
			value: task.title,
		});

		const dateRow = card.createDiv({ cls: "dida-cal-popup-row" });
		dateRow.createSpan({ text: "📅" });
		const dateInput = dateRow.createEl("input", {
			type: "date",
			value: task.dueDate || "",
		});

		const doSave = () => {
			const updated: TaskItem = {
				...task,
				title: titleInput.value.trim() || task.title,
			};
			const newLine = withDueDate(withTitle(updated, updated.title), dateInput.value || task.dueDate || todayStr());
			void this.plugin.taskIndex.updateTask(task, newLine).then((ok) => {
				this.popup = null;
				this.render();
				if (!ok) new Notice("任务行已变化，保存失败，请重试");
			});
		};

		const btnRow = card.createDiv({ cls: "dida-cal-popup-btns" });
		const save = btnRow.createEl("button", { text: "保存", cls: "mod-cta" });
		save.onclick = doSave;
		const cancel = btnRow.createEl("button", { text: "取消" });
		cancel.onclick = () => {
			this.popup = null;
			this.render();
		};

		// 回车即保存（F6 交互补充）
		titleInput.onkeydown = (e) => {
			if (e.key === "Enter") doSave();
			e.stopPropagation();
		};
		dateInput.onkeydown = (e) => {
			if (e.key === "Enter") doSave();
			e.stopPropagation();
		};

		titleInput.focus();
		titleInput.select();
	}

	private async toggleTask(task: TaskItem): Promise<void> {
		const line = toggledLine(this.rawLineOf(task), todayStr());
		const ok = await this.plugin.taskIndex.toggleDone(task, line);
		if (!ok) new Notice("任务行已变化，操作失败，请刷新后重试");
	}

	// ---------- 周视图（FR-2） ----------

	private renderWeek(root: HTMLElement): void {
		const dates = weekDates(this.cursor, this.plugin.settings.weekStart);
		const today = todayStr();

		const wrap = root.createDiv({ cls: "dida-week" });

		// 头部：角落 + 7 天（星期 + 日期，今天列高亮 F13）
		const head = wrap.createDiv({ cls: "dida-week-head" });
		head.createDiv({ cls: "dida-week-corner" });
		for (const dateStr of dates) {
			const d = new Date(dateStr + "T00:00:00");
			const wd = WEEKDAY_CN[(d.getDay() + 6) % 7];
			const cell = head.createDiv({
				cls: "dida-week-dayhead" + (dateStr === today ? " is-today" : ""),
			});
			cell.createSpan({ text: `周${wd} ` });
			cell.createSpan({
				text: String(d.getDate()),
				cls: "dida-week-daynum" + (dateStr === today ? " is-today-num" : ""),
			});
		}

		// 全天区（F10）：无 ⏰ 时段的任务；拖到此处可转为全天任务
		const allDayRow = wrap.createDiv({ cls: "dida-week-allday" });
		allDayRow.createDiv({ cls: "dida-week-allday-label", text: "全天" });
		for (const dateStr of dates) {
			const cell = allDayRow.createDiv({
				cls: "dida-week-allday-cell",
				attr: { "data-date": dateStr },
			});
			let tasks = this.plugin.taskIndex
				.getTasksForDate(dateStr)
				.filter((t) => !t.startTime);
			if (!this.showCompleted) tasks = tasks.filter((t) => !t.done);
			tasks = [...tasks].sort((a, b) => Number(a.done) - Number(b.done));
			for (const t of tasks) this.renderChip(cell, t);
			this.attachAllDayInteractions(cell, dateStr);
		}

		// 时间轴主体（F9：7 列 × 24 小时）
		const body = wrap.createDiv({ cls: "dida-week-body" });
		const timeCol = body.createDiv({ cls: "dida-week-timecol" });
		for (let h = 0; h < 24; h++) {
			timeCol.createDiv({
				cls: "dida-week-timelabel",
				text: `${String(h).padStart(2, "0")}:00`,
			});
		}
		for (const dateStr of dates) {
			const col = body.createDiv({
				cls: "dida-week-col" + (dateStr === today ? " is-today" : ""),
				attr: { "data-date": dateStr },
			});
			// 24 个小时槽：点击时间格快建（F11）
			for (let h = 0; h < 24; h++) {
				const hour = h;
				const slot = col.createDiv({ cls: "dida-week-slot" });
				slot.onclick = () => this.openWeekQuickAdd(col, dateStr, hour);
			}
			// 拖拽落点挂在列上（任务块覆盖在槽上，事件冒泡不到槽）：
			// 纵向位置决定新时间，横向所在列决定新日期（F12）
			this.attachColumnDrop(col, dateStr);
			// 定时任务块（重叠任务分栏并排）
			let dayTasks = this.plugin.taskIndex.getTasksForDate(dateStr);
			if (!this.showCompleted) dayTasks = dayTasks.filter((t) => !t.done);
			for (const b of layoutTimedTasks(dayTasks)) this.renderWeekBlock(col, b);
			// 当前时间红线（F14）
			if (dateStr === today) {
				const line = col.createDiv({ cls: "dida-week-nowline" });
				line.style.top = `${this.nowLineTop()}px`;
			}
		}

		// 初始滚动：本周滚到当前时间前 1 小时，其他周滚到 8 点
		const scrollToHour = dates.includes(today) ? new Date().getHours() - 1 : 8;
		body.scrollTop = Math.max(0, scrollToHour) * HOUR_H;
	}

	private renderWeekBlock(col: HTMLElement, b: WeekBlockLayout): void {
		const { task } = b;
		const block = col.createDiv({
			cls: "dida-week-block" + (task.done ? " is-done" : ""),
			attr: { draggable: "true", "data-task-id": task.id, title: task.title },
		});
		const laneW = 100 / b.lanes;
		block.style.top = `${b.top}px`;
		block.style.height = `${b.height}px`;
		block.style.left = `calc(${b.lane * laneW}% + 1px)`;
		block.style.width = `calc(${laneW}% - 3px)`;
		block.style.setProperty("--list-color", listColor(task.listName));

		const circle = block.createDiv({
			cls: "dida-cal-circle",
			attr: { "aria-label": "完成" },
		});
		circle.onclick = (e) => {
			e.stopPropagation();
			void this.toggleTask(task);
		};
		block.createDiv({
			cls: "dida-week-blocktime",
			text: task.endTime ? `${task.startTime}-${task.endTime}` : task.startTime ?? "",
		});
		block.createDiv({ cls: "dida-week-blocktitle", text: task.title });

		block.onclick = (e) => {
			e.stopPropagation();
			const rect = this.contentEl.getBoundingClientRect();
			this.popup = { task, x: e.clientX - rect.left, y: e.clientY - rect.top };
			this.render();
		};
		block.ondragstart = (e) => {
			e.dataTransfer?.setData("text/dida-task-id", task.id);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
		};
	}

	/** 列级拖拽落点：纵坐标 → 小时，列 → 日期 */
	private attachColumnDrop(col: HTMLElement, dateStr: string): void {
		col.ondragover = (e) => {
			if (e.dataTransfer?.types.includes("text/dida-task-id")) {
				e.preventDefault();
				col.addClass("is-drop-target");
			}
		};
		col.ondragleave = (e) => {
			// 子元素间移动不取消高亮
			if (e.relatedTarget && col.contains(e.relatedTarget as Node)) return;
			col.removeClass("is-drop-target");
		};
		col.ondrop = (e) => {
			e.preventDefault();
			col.removeClass("is-drop-target");
			const taskId = e.dataTransfer?.getData("text/dida-task-id");
			const task = this.plugin.taskIndex
				.getAllTasks()
				.find((t) => t.id === taskId);
			if (!task) return;
			const y = e.clientY - col.getBoundingClientRect().top;
			const hour = Math.max(0, Math.min(23, Math.floor(y / HOUR_H)));
			const range = droppedTimeRange(task, hour);
			void this.moveTask(task, dateStr, range.startTime, range.endTime);
		};
	}

	/** 全天区：点击空白快建（不带时段）；拖入转为全天任务 */
	private attachAllDayInteractions(cell: HTMLElement, dateStr: string): void {
		cell.onclick = (e) => {
			if (e.target !== cell) return;
			this.openQuickAdd(cell, dateStr);
		};
		cell.ondragover = (e) => {
			if (e.dataTransfer?.types.includes("text/dida-task-id")) {
				e.preventDefault();
				cell.addClass("is-drop-target");
			}
		};
		cell.ondragleave = () => cell.removeClass("is-drop-target");
		cell.ondrop = (e) => {
			e.preventDefault();
			cell.removeClass("is-drop-target");
			const taskId = e.dataTransfer?.getData("text/dida-task-id");
			const task = this.plugin.taskIndex
				.getAllTasks()
				.find((t) => t.id === taskId);
			if (task) void this.moveTask(task, dateStr, null, null);
		};
	}

	/** 时间格快速新建（F11）：默认 1 小时时段 */
	private openWeekQuickAdd(col: HTMLElement, dateStr: string, hour: number): void {
		col.querySelector(".dida-week-quickadd")?.remove();
		const box = col.createDiv({ cls: "dida-week-quickadd" });
		box.style.top = `${hour * HOUR_H}px`;
		const startTime = toHHMM(hour * 60);
		const endTime = toHHMM(hour * 60 + 60);
		const input = box.createEl("input", {
			attr: { placeholder: `${startTime} 添加任务，回车保存`, autofocus: "true" },
		});
		input.focus();

		let committed = false;
		const commit = async () => {
			if (committed) return;
			committed = true;
			const title = input.value.trim();
			if (title) {
				await this.plugin.taskIndex.createTask(
					title,
					dateStr,
					this.plugin.settings.taskInboxFile,
					buildTaskLine(title, dateStr, startTime, endTime)
				);
			} else {
				box.remove();
			}
		};
		input.onkeydown = (e) => {
			if (e.key === "Enter") void commit();
			if (e.key === "Escape") {
				committed = true;
				box.remove();
			}
			e.stopPropagation();
		};
		input.onblur = () => void commit();
	}

	/** 移动任务：改日期/时段（时段为 null = 转为全天），整行序列化回写 */
	private async moveTask(
		task: TaskItem,
		dateStr: string,
		startTime: string | null,
		endTime: string | null
	): Promise<void> {
		if (
			task.dueDate === dateStr &&
			task.startTime === startTime &&
			task.endTime === endTime
		)
			return;
		const line = serializeTask({ ...task, dueDate: dateStr, startTime, endTime });
		const ok = await this.plugin.taskIndex.updateTask(task, line);
		if (!ok) new Notice("任务行已变化，移动失败，请重试");
	}

	private nowLineTop(): number {
		const now = new Date();
		return ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_H;
	}
}
