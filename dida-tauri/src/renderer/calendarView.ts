/**
 * 日历视图（自插件 calendarView.ts 平移，去 Obsidian 化，纯 DOM）。
 * 月历：6×7 格，任务按文件夹（清单）着色；
 * 周历：7 列时间轴 + 全天区 + 当前时间红线；
 * 支持：快速新建、勾选完成、弹层编辑、拖拽改期/改时间、隐藏已完成。
 */
import type { TaskItem } from "../shared/types";
import { fmtDate, isTaskEnded, listColor, MEMO_STATUSES, todayStr } from "../shared/types";
import {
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

type PopupState = {
	task: TaskItem;
	x: number;
	y: number;
	/** 卡片任务正文（任务行之外的描述文字）；非卡片任务为 undefined */
	body?: string;
	/** 正文异步加载中（加载完成前文本框禁用） */
	bodyLoading?: boolean;
} | null;
type ViewMode = "month" | "week";

/**
 * 鼠标拖拽改期状态（自绘 ghost，不用 HTML5 原生拖放——
 * WebView2 里 dragstart/dragover 能触发但 drop 不落盘，实测不可靠）。
 */
type DragState = {
	task: TaskItem;
	ghost: HTMLElement;
	startX: number;
	startY: number;
	moved: boolean;
	target: { el: HTMLElement; dateStr: string; kind: "month" | "timed" | "allday" } | null;
};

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
	private drag: DragState | null = null;
	/** 拖拽结束后抑制紧随其后的 click（否则会误触编辑弹层） */
	private justDragged = false;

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
		if (!this.showCompleted) tasks = tasks.filter((t) => !isTaskEnded(t));
		// 排序：未结束在前，定时任务按时间排
		tasks = [...tasks].sort((a, b) => {
			if (isTaskEnded(a) !== isTaskEnded(b)) return isTaskEnded(a) ? 1 : -1;
			return (a.startTime || "99:99").localeCompare(b.startTime || "99:99");
		});

		const visible = tasks.slice(0, MAX_CHIPS_PER_DAY);
		const hidden = tasks.length - visible.length;
		for (const task of visible) this.renderChip(cell, task);
		if (hidden > 0) div(cell, "dida-cal-more", `+${hidden}`);
	}

	/** 任务条（月视图格子内 / 周视图全天区共用） */
	private renderChip(cell: HTMLElement, task: TaskItem): void {
		const chip = div(cell, "dida-cal-chip" + (isTaskEnded(task) ? " is-done" : ""));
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

		// 点击 → 编辑弹层（拖拽刚结束时抑制）
		chip.onclick = (e) => {
			if (this.justDragged) return;
			this.openPopup(task, e);
		};

		// 鼠标拖拽改期
		this.attachDrag(chip, task);
	}

	// ---------- 鼠标拖拽改期（自绘 ghost；WebView2 原生 HTML5 拖放 drop 不可靠） ----------

	private attachDrag(el: HTMLElement, task: TaskItem): void {
		el.addEventListener("mousedown", (e) => {
			if (e.button !== 0 || this.drag) return;
			const startX = e.clientX;
			const startY = e.clientY;
			const state: DragState = {
				task,
				ghost: null as unknown as HTMLElement,
				startX,
				startY,
				moved: false,
				target: null,
			};
			this.drag = state;

			const onMove = (ev: MouseEvent) => {
				if (this.drag !== state) return;
				if (!state.moved) {
					if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
					state.moved = true;
					state.ghost = this.makeDragGhost(el);
					document.body.classList.add("dida-dragging");
				}
				ev.preventDefault();
				state.ghost.style.left = `${ev.clientX + 10}px`;
				state.ghost.style.top = `${ev.clientY + 10}px`;
				this.updateDragTarget(ev.clientX, ev.clientY);
			};
			const teardown = () => {
				document.removeEventListener("mousemove", onMove);
				document.removeEventListener("mouseup", onUp);
				document.removeEventListener("mouseleave", onLeave);
				document.body.classList.remove("dida-dragging");
			};
			// 松开/离开：按落点结算；未过拖动阈值则视为普通点击
			const onUp = (ev: MouseEvent) => {
				teardown();
				if (this.drag !== state) return;
				this.drag = null;
				const wasMoved = state.moved;
				if (wasMoved) {
					state.ghost.remove();
					this.justDragged = true;
					setTimeout(() => (this.justDragged = false), 300);
					this.updateDragTarget(ev.clientX, ev.clientY);
				}
				this.clearDragTarget();
				if (wasMoved) this.dropDrag(state.task, ev.clientX, ev.clientY);
			};
			const onLeave = () => {
				teardown();
				if (this.drag !== state) return;
				this.drag = null;
				if (state.moved) state.ghost.remove();
				this.clearDragTarget();
			};
			document.addEventListener("mousemove", onMove);
			document.addEventListener("mouseup", onUp);
			document.addEventListener("mouseleave", onLeave);
		});
	}

	/** 拖拽浮影：克隆任务条本体，固定定位、不挡指针 */
	private makeDragGhost(el: HTMLElement): HTMLElement {
		const ghost = el.cloneNode(true) as HTMLElement;
		ghost.classList.add("dida-drag-ghost");
		ghost.removeAttribute("title");
		ghost.style.width = `${el.getBoundingClientRect().width}px`;
		document.body.appendChild(ghost);
		return ghost;
	}

	/** 指针下的落点：全天区 > 周视图时间列 > 月视图格子 */
	private hitDragTarget(x: number, y: number): DragState["target"] {
		const hit = document.elementFromPoint(x, y) as HTMLElement | null;
		if (!hit) return null;
		const allday = hit.closest<HTMLElement>(".dida-week-allday-cell");
		if (allday?.dataset.date) return { el: allday, dateStr: allday.dataset.date, kind: "allday" };
		const col = hit.closest<HTMLElement>(".dida-week-col");
		if (col?.dataset.date) return { el: col, dateStr: col.dataset.date, kind: "timed" };
		const day = hit.closest<HTMLElement>(".dida-cal-day");
		if (day?.dataset.date) return { el: day, dateStr: day.dataset.date, kind: "month" };
		return null;
	}

	private updateDragTarget(x: number, y: number): void {
		const state = this.drag;
		if (!state) return;
		const found = this.hitDragTarget(x, y);
		if (state.target?.el === found?.el) return;
		this.clearDragTarget();
		state.target = found;
		if (found) found.el.classList.add("is-drop-target");
	}

	private clearDragTarget(): void {
		this.root
			.querySelectorAll(".is-drop-target")
			.forEach((el) => el.classList.remove("is-drop-target"));
		if (this.drag) this.drag.target = null;
	}

	/** 落点结算：月格子只改日期；全天区清时段；时间列按纵坐标定新时段 */
	private dropDrag(task: TaskItem, x: number, y: number): void {
		const target = this.hitDragTarget(x, y);
		if (!target) return;
		// 用最新任务数据落盘（拖拽期间文件可能已被其他窗口改过）
		const fresh = this.index.getAllTasks().find((t) => t.id === task.id) ?? task;
		if (target.kind === "month") {
			if (fresh.dueDate !== target.dateStr) {
				if (fresh.kind === "memo") {
					void this.index.updateMemoTask(fresh, { due: target.dateStr });
				} else {
					void this.index.updateTask(fresh, withDueDate(serializeTask(fresh), target.dateStr));
				}
			}
		} else if (target.kind === "allday") {
			void this.moveTask(fresh, target.dateStr, null, null);
		} else {
			const rect = target.el.getBoundingClientRect();
			const hour = Math.max(0, Math.min(23, Math.floor((y - rect.top) / HOUR_H)));
			const range = droppedTimeRange(fresh, hour);
			void this.moveTask(fresh, target.dateStr, range.startTime, range.endTime);
		}
	}

	private attachCellInteractions(cell: HTMLElement, dateStr: string): void {
		cell.onclick = (e) => {
			// 仅点击空白区域触发快速新建
			if (e.target !== cell && !(e.target as HTMLElement).classList.contains("dida-cal-daynum"))
				return;
			this.openQuickAdd(cell, dateStr);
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
				await this.index.createMemoTaskFile(title, dateStr, null, null);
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

	/** 打开任务弹层；便签任务 / 卡片任务均异步载入正文（frontmatter 之后的 Markdown） */
	private openPopup(task: TaskItem, e: MouseEvent): void {
		e.stopPropagation();
		const rect = this.root.getBoundingClientRect();
		// 便签任务与卡片任务（整个文件 = 这张任务）都可在弹层里直接编辑正文
		const editable = task.kind === "memo" || this.index.isCardTask(task);
		this.popup = {
			task,
			x: e.clientX - rect.left,
			y: e.clientY - rect.top,
			body: editable ? "" : undefined,
			bodyLoading: editable,
		};
		this.render();
		if (editable) {
			const reader =
				task.kind === "memo" ? this.index.readMemoBody(task) : this.index.readCardBody(task);
			void reader.then((body) => {
				const p = this.popup;
				if (!p || p.task.id !== task.id || !p.bodyLoading) return;
				p.body = body ?? "";
				p.bodyLoading = false;
				this.render();
			});
		}
	}

	private renderPopup(root: HTMLElement): void {
		if (!this.popup) return;
		const { task, x, y, body, bodyLoading } = this.popup;

		const overlay = div(root, "dida-cal-popup-overlay");
		overlay.onclick = () => {
			this.popup = null;
			this.render();
		};

		const card = div(overlay, "dida-cal-popup");
		// 卡片内的点击（输入框/文本框/按钮）不得冒泡到遮罩，否则点一下就关
		card.onclick = (e) => e.stopPropagation();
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

		// 便签任务：四态选择器 + 时间段 + 正文编辑；
		// 卡片任务（文件名 = 任务名）：可编辑正文；内嵌在笔记里的任务给出提示
		let bodyInput: HTMLTextAreaElement | null = null;
		let statusSelect: HTMLSelectElement | null = null;
		let timeStartInput: HTMLInputElement | null = null;
		let timeEndInput: HTMLInputElement | null = null;
		const makeBodyInput = (): void => {
			const bodyRow = div(card, "dida-cal-popup-row");
			bodyInput = document.createElement("textarea");
			bodyInput.className = "dida-cal-popup-body";
			bodyInput.rows = 4;
			bodyInput.value = body ?? "";
			if (bodyLoading) {
				bodyInput.disabled = true;
				bodyInput.placeholder = "加载中…";
			} else {
				bodyInput.placeholder = "正文（Markdown）…";
			}
			bodyRow.appendChild(bodyInput);
		};
		if (task.kind === "memo") {
			const statusRow = div(card, "dida-cal-popup-row");
			span(statusRow, undefined, "状态");
			statusSelect = document.createElement("select");
			for (const s of MEMO_STATUSES) {
				const opt = document.createElement("option");
				opt.value = s;
				opt.textContent = s;
				if (s === task.status) opt.selected = true;
				statusSelect.appendChild(opt);
			}
			statusRow.appendChild(statusSelect);

			const timeRow = div(card, "dida-cal-popup-row");
			span(timeRow, undefined, "⏰");
			timeStartInput = document.createElement("input");
			timeStartInput.type = "time";
			timeStartInput.value = task.startTime || "";
			timeRow.appendChild(timeStartInput);
			span(timeRow, undefined, "—");
			timeEndInput = document.createElement("input");
			timeEndInput.type = "time";
			timeEndInput.value = task.endTime || "";
			timeRow.appendChild(timeEndInput);

			makeBodyInput();
		} else if (this.index.isCardTask(task)) {
			makeBodyInput();
		} else {
			div(card, "dida-cal-popup-hint", "该任务内嵌在笔记文件中，正文请直接编辑对应笔记。");
		}

		const doSave = () => {
			const newTitle = titleInput.value.trim() || task.title;
			void (async () => {
				let ok: boolean;
				if (task.kind === "memo") {
					// 便签任务：写 frontmatter（due/time/status）＋正文，标题改名走文件重命名
					const due = dateInput.value || task.dueDate || todayStr();
					let time = "";
					if (timeStartInput?.value && timeEndInput?.value) {
						time = `${timeStartInput.value}-${timeEndInput.value}`;
					}
					const status = statusSelect ? statusSelect.value : task.status;
					ok = await this.index.updateMemoTask(task, {
						due,
						time,
						status,
						body: bodyInput?.value,
					});
					if (ok) await this.index.renameCardFileIfMatches(task, newTitle);
				} else {
					const newLine = withDueDate(
						withTitle(task, newTitle),
						dateInput.value || task.dueDate || todayStr()
					);
					if (bodyInput) {
						// 卡片任务：任务行 + 正文一次落盘
						ok = await this.index.updateCard(task, newLine, bodyInput.value);
					} else {
						ok = await this.index.updateTask(task, newLine);
					}
					// 先按旧路径改行，再同步改文件名（文件名 = 任务名的卡片式任务）
					if (ok) await this.index.renameCardFileIfMatches(task, newTitle);
				}
				this.popup = null;
				this.render();
				if (!ok)
					window.alert(
						task.kind === "memo" ? "便签属性已变化，保存失败，请重试" : "任务行已变化，保存失败，请重试"
					);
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
		timeStartInput?.addEventListener("keydown", (e) => {
			if (e.key === "Enter") doSave();
			e.stopPropagation();
		});
		timeEndInput?.addEventListener("keydown", (e) => {
			if (e.key === "Enter") doSave();
			e.stopPropagation();
		});

		titleInput.focus();
		titleInput.select();
	}

	private async toggleTask(task: TaskItem): Promise<void> {
		if (task.kind === "memo") {
			// 便签任务：圆圈 = 快捷切「完成/未完成」（done ↔ todo）
			const next = task.status === "已完成" ? "未开始" : "已完成";
			const ok = await this.index.updateMemoTask(task, { status: next });
			if (!ok) window.alert("便签属性已变化，操作失败，请刷新后重试");
			return;
		}
		// 基于原始行切换完成态：重建行（serializeTask）会丢失用户手写的格式
		// （多余空格、字段顺序），且原始行本身就是行级写保护的校验基准
		const line = toggledLine(task.rawLine, todayStr());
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
			if (!this.showCompleted) tasks = tasks.filter((t) => !isTaskEnded(t));
			tasks = [...tasks].sort((a, b) => Number(isTaskEnded(a)) - Number(isTaskEnded(b)));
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
			// 定时任务块（重叠任务分栏并排）
			let dayTasks = this.index.getTasksForDate(dateStr);
			if (!this.showCompleted) dayTasks = dayTasks.filter((t) => !isTaskEnded(t));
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
		const block = div(col, "dida-week-block" + (isTaskEnded(task) ? " is-done" : ""));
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
			if (this.justDragged) return;
			this.openPopup(task, e);
		};
		this.attachDrag(block, task);
	}

	/** 全天区：点击空白快建（不带时段） */
	private attachAllDayInteractions(cell: HTMLElement, dateStr: string): void {
		cell.onclick = (e) => {
			if (e.target !== cell) return;
			this.openQuickAdd(cell, dateStr);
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
				await this.index.createMemoTaskFile(title, dateStr, startTime, endTime);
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
		if (task.kind === "memo") {
			const time = startTime && endTime ? `${startTime}-${endTime}` : "";
			const ok = await this.index.updateMemoTask(task, { due: dateStr, time });
			if (!ok) window.alert("便签属性已变化，移动失败，请重试");
			return;
		}
		const line = serializeTask({ ...task, dueDate: dateStr, startTime, endTime });
		const ok = await this.index.updateTask(task, line);
		if (!ok) window.alert("任务行已变化，移动失败，请重试");
	}

	private nowLineTop(): number {
		const now = new Date();
		return ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_H;
	}
}
