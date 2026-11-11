/**
 * 日历视图（自插件 calendarView.ts 平移，去 Obsidian 化，纯 DOM）。
 * 月历：6×7 格，任务按文件夹（清单）着色；
 * 周历：7 列时间轴 + 全天区 + 当前时间红线；
 * 支持：快速新建、勾选完成、弹层编辑、拖拽改期/改时间、隐藏已完成。
 */
import type { TaskItem } from "../shared/types";
import { fmtDate, listColor, todayStr } from "../shared/types";
import {
	buildTaskLine,
	serializeTask,
	toggledLine,
	withDueDate,
	withTitle,
} from "../shared/taskParser";
import {
	HOUR_H,
	weekDates,
	layoutTimedTasks,
	droppedTimeRange,
	toHHMM,
	type WeekBlockLayout,
} from "../shared/weekLayout";
import { TaskIndexFs } from "./taskIndexFs";

const MAX_CHIPS_PER_DAY = 3;
const WEEKDAY_CN = ["一", "二", "三", "四", "五", "六", "日"];

type PopupState = { task: TaskItem; x: number; y: number } | null;
type ViewMode = "month" | "week";

/** 极简 DOM 助手（替代 Obsidian 的 createDiv/createEl） */
function div(parent: HTMLElement, cls?: string, text?: string): HTMLElement {
	const el = document.createElement("div");
	if (cls) el.className = cls;
	if (text !== undefined) el.textContent = text;
	parent.appendChild(el);
	return el;
}
function span(parent: HTMLElement, cls?: string, text?: string): HTMLElement {
	const el = document.createElement("span");
	if (cls) el.className = cls;
	if (text !== undefined) el.textContent = text;
	parent.appendChild(el);
	return el;
}
function button(parent: HTMLElement, text: string, cls?: string): HTMLButtonElement {
	const el = document.createElement("button");
	el.textContent = text;
	if (cls) el.className = cls;
	parent.appendChild(el);
	return el;
}

export class CalendarView {
	private root: HTMLElement;
	private index: TaskIndexFs;
	private cursor: Date;
	private mode: ViewMode = "month";
	private showCompleted = true;
	private popup: PopupState = null;
	private unsub: (() => void) | null = null;
	private nowTimer: ReturnType<typeof setInterval> | null = null;

	constructor(root: HTMLElement, index: TaskIndexFs) {
		this.root = root;
		this.index = index;
		this.cursor = new Date();
	}

	start(): void {
		this.unsub = this.index.onChange(() => this.render());
		// 周视图当前时间红线每分钟前移
		this.nowTimer = setInterval(() => {
			const top = `${this.nowLineTop()}px`;
			this.root
				.querySelectorAll<HTMLElement>(".dida-week-nowline")
				.forEach((el) => (el.style.top = top));
		}, 60_000);
		this.render();
	}

	stop(): void {
		this.unsub?.();
		this.unsub = null;
		if (this.nowTimer !== null) clearInterval(this.nowTimer);
		this.nowTimer = null;
	}

	// ---------- 渲染 ----------

	render(): void {
		const root = this.root;
		root.innerHTML = "";
		root.classList.add("dida-calendar");

		const bar = div(root, "dida-cal-toolbar");
		const nav = div(bar, "dida-cal-nav");
		const prev = button(nav, "‹", "dida-cal-navbtn");
		prev.onclick = () => this.shift(-1);
		const label = span(nav, "dida-cal-monthlabel", this.periodLabel());
		label.onclick = () => this.shift(0, true);
		const next = button(nav, "›", "dida-cal-navbtn");
		next.onclick = () => this.shift(1);

		const todayBtn = button(bar, "今天", "dida-cal-todaybtn");
		todayBtn.onclick = () => this.shift(0, true);

		const right = div(bar, "dida-cal-right");
		const viewToggle = button(
			right,
			this.mode === "month" ? "周" : "月",
			"dida-cal-viewtoggle"
		);
		viewToggle.title = this.mode === "month" ? "切换到周视图" : "切换到月视图";
		viewToggle.onclick = () => {
			this.mode = this.mode === "month" ? "week" : "month";
			this.render();
		};
		const doneToggle = button(
			right,
			this.showCompleted ? "隐藏已完成" : "显示已完成",
			"dida-cal-donetoggle"
		);
		doneToggle.onclick = () => {
			this.showCompleted = !this.showCompleted;
			this.render();
		};

		if (this.mode === "week") {
			this.renderWeek(root);
			this.renderPopup(root);
			return;
		}

		// 星期表头（周一起）
		const weekdayRow = div(root, "dida-cal-weekdays");
		for (const w of WEEKDAY_CN) div(weekdayRow, "dida-cal-weekday", w);

		const grid = div(root, "dida-cal-grid");
		// 月视图只取 cursor 的年月，首格偏移按当月 1 日计算
		const firstOfMonth = new Date(this.cursor.getFullYear(), this.cursor.getMonth(), 1);
		const firstOffset = (firstOfMonth.getDay() + 6) % 7; // weekStart = 1（周一）
		const start = new Date(firstOfMonth);
		start.setDate(1 - firstOffset);
		const today = todayStr();

		for (let i = 0; i < 42; i++) {
			const date = new Date(start);
			date.setDate(start.getDate() + i);
			const dateStr = fmtDate(date);
			const isCurrentMonth = date.getMonth() === this.cursor.getMonth();
			const cell = div(
				grid,
				"dida-cal-day" +
					(isCurrentMonth ? "" : " is-other-month") +
					(dateStr === today ? " is-today" : "")
			);
			cell.dataset.date = dateStr;
			div(cell, "dida-cal-daynum" + (dateStr === today ? " is-today-num" : ""), String(date.getDate()));
			this.renderDayTasks(cell, dateStr);
			this.attachCellInteractions(cell, dateStr);
		}

		this.renderPopup(root);
	}

	/** 工具条中部标签：月视图显年月，周视图显日期范围 */
	private periodLabel(): string {
		if (this.mode === "month") {
			return `${this.cursor.getFullYear()}年${this.cursor.getMonth() + 1}月`;
		}
		const dates = weekDates(this.cursor, 1);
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

	private renderDayTasks(cell: HTMLElement, dateStr: string): void {
		let tasks = this.index.getTasksForDate(dateStr);
		if (!this.showCompleted) tasks = tasks.filter((t) => !t.done);
		// 排序：未完成在前，定时任务按时间排
		tasks = [...tasks].sort((a, b) => {
			if (a.done !== b.done) return a.done ? 1 : -1;
			return (a.startTime || "99:99").localeCompare(b.startTime || "99:99");
		});

		const visible = tasks.slice(0, MAX_CHIPS_PER_DAY);
		const hidden = tasks.length - visible.length;
		for (const task of visible) this.renderChip(cell, task);
		if (hidden > 0) div(cell, "dida-cal-more", `+${hidden}`);
	}

	private renderChip(cell: HTMLElement, task: TaskItem): void {
		const chip = div(cell, "dida-cal-chip" + (task.done ? " is-done" : ""));
		chip.draggable = true;
		chip.dataset.taskId = task.id;
		chip.style.setProperty("--list-color", listColor(task.listName));

		// 完成圆圈
		const circle = div(chip, "dida-cal-circle");
		circle.title = "完成";
		circle.onclick = (e) => {
			e.stopPropagation();
			void this.toggleTask(task);
		};

		const timeLabel = task.startTime ? `${task.startTime} ` : "";
		const title = span(chip, "dida-cal-chiptitle", timeLabel + task.title);
		title.title = task.title;

		// 点击 → 编辑弹层
		chip.onclick = (e) => {
			e.stopPropagation();
			const rect = this.root.getBoundingClientRect();
			this.popup = { task, x: e.clientX - rect.left, y: e.clientY - rect.top };
			this.render();
		};

		// 拖拽改期
		chip.ondragstart = (e) => {
			e.dataTransfer?.setData("text/dida-task-id", task.id);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
		};
	}

	private attachCellInteractions(cell: HTMLElement, dateStr: string): void {
		cell.onclick = (e) => {
			// 仅点击空白区域触发快速新建
			if (e.target !== cell && !(e.target as HTMLElement).classList.contains("dida-cal-daynum"))
				return;
			this.openQuickAdd(cell, dateStr);
		};

		cell.ondragover = (e) => {
			if (e.dataTransfer?.types.includes("text/dida-task-id")) {
				e.preventDefault();
				cell.classList.add("is-drop-target");
			}
		};
		cell.ondragleave = () => cell.classList.remove("is-drop-target");
		cell.ondrop = (e) => {
			e.preventDefault();
			cell.classList.remove("is-drop-target");
			const taskId = e.dataTransfer?.getData("text/dida-task-id");
			if (!taskId) return;
			const task = this.index.getAllTasks().find((t) => t.id === taskId);
			if (task && task.dueDate !== dateStr) {
				void this.index.updateTask(task, withDueDate(serializeTask(task), dateStr));
			}
		};
	}

	// ---------- 快速新建 ----------

	private openQuickAdd(cell: HTMLElement, dateStr: string): void {
		cell.querySelector(".dida-cal-quickadd")?.remove();
		const box = div(cell, "dida-cal-quickadd");
		const input = document.createElement("input");
		input.placeholder = "添加任务，回车保存";
		box.appendChild(input);
		input.focus();

		let committed = false;
		const commit = async () => {
			if (committed) return;
			committed = true;
			const title = input.value.trim();
			if (title) {
				await this.index.createTaskFile(title, buildTaskLine(title, dateStr));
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

	// ---------- 弹层编辑 ----------

	private renderPopup(root: HTMLElement): void {
		if (!this.popup) return;
		const { task, x, y } = this.popup;

		const overlay = div(root, "dida-cal-popup-overlay");
		overlay.onclick = () => {
			this.popup = null;
			this.render();
		};

		const card = div(overlay, "dida-cal-popup");
		const width = 280;
		card.style.left = `${Math.max(8, Math.min(x, root.clientWidth - width - 8))}px`;
		card.style.top = `${Math.max(8, y - 20)}px`;

		div(card, "dida-cal-popup-list", `📁 ${task.listName}`);

		const titleRow = div(card, "dida-cal-popup-row");
		const circle = div(titleRow, "dida-cal-circle" + (task.done ? " is-checked" : ""));
		circle.onclick = () => {
			// 切换完成后任务行变化，弹层数据已过期，直接关闭避免回写旧状态
			this.popup = null;
			void this.toggleTask(task);
		};
		const titleInput = document.createElement("input");
		titleInput.className = "dida-cal-popup-title";
		titleInput.value = task.title;
		titleRow.appendChild(titleInput);

		const dateRow = div(card, "dida-cal-popup-row");
		span(dateRow, undefined, "📅");
		const dateInput = document.createElement("input");
		dateInput.type = "date";
		dateInput.value = task.dueDate || "";
		dateRow.appendChild(dateInput);

		const doSave = () => {
			const newTitle = titleInput.value.trim() || task.title;
			const newLine = withDueDate(
				withTitle(task, newTitle),
				dateInput.value || task.dueDate || todayStr()
			);
			void (async () => {
				// 先按旧路径改行，再同步改文件名（文件名 = 任务名的卡片式任务）
				const ok = await this.index.updateTask(task, newLine);
				if (ok) await this.index.renameCardFileIfMatches(task, newTitle);
				this.popup = null;
				this.render();
				if (!ok) window.alert("任务行已变化，保存失败，请重试");
			})();
		};

		const btnRow = div(card, "dida-cal-popup-btns");
		const save = button(btnRow, "保存");
		save.className = "mod-cta";
		save.onclick = doSave;
		const cancel = button(btnRow, "取消");
		cancel.onclick = () => {
			this.popup = null;
			this.render();
		};

		// 回车即保存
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
		const line = toggledLine(serializeTask(task), todayStr());
		const ok = await this.index.updateTask(task, line);
		if (!ok) window.alert("任务行已变化，操作失败，请刷新后重试");
	}

	// ---------- 周视图 ----------

	private renderWeek(root: HTMLElement): void {
		const dates = weekDates(this.cursor, 1);
		const today = todayStr();

		const wrap = div(root, "dida-week");

		// 头部：角落 + 7 天（星期 + 日期，今天列高亮）
		const head = div(wrap, "dida-week-head");
		div(head, "dida-week-corner");
		for (const dateStr of dates) {
			const d = new Date(dateStr + "T00:00:00");
			const wd = WEEKDAY_CN[(d.getDay() + 6) % 7];
			const cell = div(head, "dida-week-dayhead" + (dateStr === today ? " is-today" : ""));
			span(cell, undefined, `周${wd} `);
			span(cell, "dida-week-daynum" + (dateStr === today ? " is-today-num" : ""), String(d.getDate()));
		}

		// 全天区：无 ⏰ 时段的任务；拖到此处可转为全天任务
		const allDayRow = div(wrap, "dida-week-allday");
		div(allDayRow, "dida-week-allday-label", "全天");
		for (const dateStr of dates) {
			const cell = div(allDayRow, "dida-week-allday-cell");
			cell.dataset.date = dateStr;
			let tasks = this.index.getTasksForDate(dateStr).filter((t) => !t.startTime);
			if (!this.showCompleted) tasks = tasks.filter((t) => !t.done);
			tasks = [...tasks].sort((a, b) => Number(a.done) - Number(b.done));
			for (const t of tasks) this.renderChip(cell, t);
			this.attachAllDayInteractions(cell, dateStr);
		}

		// 时间轴主体：7 列 × 24 小时
		const body = div(wrap, "dida-week-body");
		const timeCol = div(body, "dida-week-timecol");
		for (let h = 0; h < 24; h++) {
			div(timeCol, "dida-week-timelabel", `${String(h).padStart(2, "0")}:00`);
		}
		for (const dateStr of dates) {
			const col = div(body, "dida-week-col" + (dateStr === today ? " is-today" : ""));
			col.dataset.date = dateStr;
			// 24 个小时槽：点击时间格快建
			for (let h = 0; h < 24; h++) {
				const slot = div(col, "dida-week-slot");
				const hour = h;
				slot.onclick = () => this.openWeekQuickAdd(col, dateStr, hour);
			}
			// 拖拽落点挂在列上（任务块覆盖在槽上，事件冒泡不到槽）：
			// 纵向位置决定新时间，横向所在列决定新日期
			this.attachColumnDrop(col, dateStr);
			// 定时任务块（重叠任务分栏并排）
			let dayTasks = this.index.getTasksForDate(dateStr);
			if (!this.showCompleted) dayTasks = dayTasks.filter((t) => !t.done);
			for (const b of layoutTimedTasks(dayTasks)) this.renderWeekBlock(col, b);
			// 当前时间红线
			if (dateStr === today) {
				const line = div(col, "dida-week-nowline");
				line.style.top = `${this.nowLineTop()}px`;
			}
		}

		// 初始滚动：本周滚到当前时间前 1 小时，其他周滚到 8 点
		const scrollToHour = dates.includes(today) ? new Date().getHours() - 1 : 8;
		body.scrollTop = Math.max(0, scrollToHour) * HOUR_H;
	}

	private renderWeekBlock(col: HTMLElement, b: WeekBlockLayout): void {
		const { task } = b;
		const block = div(col, "dida-week-block" + (task.done ? " is-done" : ""));
		block.draggable = true;
		block.dataset.taskId = task.id;
		block.title = task.title;
		const laneW = 100 / b.lanes;
		block.style.top = `${b.top}px`;
		block.style.height = `${b.height}px`;
		block.style.left = `calc(${b.lane * laneW}% + 1px)`;
		block.style.width = `calc(${laneW}% - 3px)`;
		block.style.setProperty("--list-color", listColor(task.listName));

		const circle = div(block, "dida-cal-circle");
		circle.title = "完成";
		circle.onclick = (e) => {
			e.stopPropagation();
			void this.toggleTask(task);
		};
		div(
			block,
			"dida-week-blocktime",
			task.endTime ? `${task.startTime}-${task.endTime}` : (task.startTime ?? "")
		);
		div(block, "dida-week-blocktitle", task.title);

		block.onclick = (e) => {
			e.stopPropagation();
			const rect = this.root.getBoundingClientRect();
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
				col.classList.add("is-drop-target");
			}
		};
		col.ondragleave = (e) => {
			// 子元素间移动不取消高亮
			if (e.relatedTarget && col.contains(e.relatedTarget as Node)) return;
			col.classList.remove("is-drop-target");
		};
		col.ondrop = (e) => {
			e.preventDefault();
			col.classList.remove("is-drop-target");
			const taskId = e.dataTransfer?.getData("text/dida-task-id");
			const task = this.index.getAllTasks().find((t) => t.id === taskId);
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
				cell.classList.add("is-drop-target");
			}
		};
		cell.ondragleave = () => cell.classList.remove("is-drop-target");
		cell.ondrop = (e) => {
			e.preventDefault();
			cell.classList.remove("is-drop-target");
			const taskId = e.dataTransfer?.getData("text/dida-task-id");
			const task = this.index.getAllTasks().find((t) => t.id === taskId);
			if (task) void this.moveTask(task, dateStr, null, null);
		};
	}

	/** 时间格快速新建：默认 1 小时时段 */
	private openWeekQuickAdd(col: HTMLElement, dateStr: string, hour: number): void {
		col.querySelector(".dida-week-quickadd")?.remove();
		const box = div(col, "dida-week-quickadd");
		box.style.top = `${hour * HOUR_H}px`;
		const startTime = toHHMM(hour * 60);
		const endTime = toHHMM(hour * 60 + 60);
		const input = document.createElement("input");
		input.placeholder = `${startTime} 添加任务，回车保存`;
		box.appendChild(input);
		input.focus();

		let committed = false;
		const commit = async () => {
			if (committed) return;
			committed = true;
			const title = input.value.trim();
			if (title) {
				await this.index.createTaskFile(title, buildTaskLine(title, dateStr, startTime, endTime));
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
		const ok = await this.index.updateTask(task, line);
		if (!ok) window.alert("任务行已变化，移动失败，请重试");
	}

	private nowLineTop(): number {
		const now = new Date();
		return ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_H;
	}
}
