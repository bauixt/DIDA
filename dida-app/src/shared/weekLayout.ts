/**
 * 周视图纯计算逻辑（FR-2）：周日期推算、时间换算、重叠任务分栏。
 * 与 DOM/Obsidian 解耦，便于单元测试。
 */
import { TaskItem, fmtDate } from "./types";

/** 每小时槽位高度（px），渲染层与布局层共用 */
export const HOUR_H = 44;
/** 无结束时间任务的默认时长（分钟） */
export const DEFAULT_DURATION_MIN = 60;

/** "HH:mm" → 分钟数 */
export function toMin(hhmm: string): number {
	const [h, m] = hhmm.split(":").map(Number);
	return (h || 0) * 60 + (m || 0);
}

/** 分钟数 → "HH:mm"，钳制在 00:00–23:59 */
export function toHHMM(min: number): string {
	const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(min)));
	const h = Math.floor(clamped / 60);
	const m = clamped % 60;
	return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** 任务时长（分钟）：无结束时间或跨午夜等异常一律按默认时长 */
export function durationMin(t: TaskItem): number {
	if (!t.startTime) return DEFAULT_DURATION_MIN;
	if (!t.endTime) return DEFAULT_DURATION_MIN;
	const d = toMin(t.endTime) - toMin(t.startTime);
	return d > 0 ? d : DEFAULT_DURATION_MIN;
}

/** 含 cursor 的那一周的 7 天（weekStart：1=周一 0=周日），返回 YYYY-MM-DD 数组 */
export function weekDates(cursor: Date, weekStart: 0 | 1): string[] {
	const d = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate());
	const offset = (d.getDay() + 7 - weekStart) % 7;
	d.setDate(d.getDate() - offset);
	const out: string[] = [];
	for (let i = 0; i < 7; i++) {
		out.push(fmtDate(d));
		d.setDate(d.getDate() + 1);
	}
	return out;
}

export interface WeekBlockLayout {
	task: TaskItem;
	/** 距列顶 px */
	top: number;
	/** 块高 px（有最小值，保证极短任务可点） */
	height: number;
	/** 分栏序号（0 起）与总栏数：用于重叠任务左右排开 */
	lane: number;
	lanes: number;
}

/**
 * 把一天的定时任务换算成绝对定位块。
 * 重叠任务用区间划分（interval partitioning）分到不同栏，左右并排。
 */
export function layoutTimedTasks(tasks: TaskItem[]): WeekBlockLayout[] {
	const timed = tasks
		.filter((t) => t.startTime)
		.sort((a, b) => {
			const d = toMin(a.startTime!) - toMin(b.startTime!);
			if (d !== 0) return d;
			return durationMin(b) - durationMin(a); // 同起点：长的在左栏
		});
	const laneEnds: number[] = []; // 每栏当前占用到的分钟数
	const out: WeekBlockLayout[] = [];
	for (const t of timed) {
		const start = toMin(t.startTime!);
		const end = Math.min(start + durationMin(t), 24 * 60);
		let lane = laneEnds.findIndex((e) => e <= start);
		if (lane === -1) {
			lane = laneEnds.length;
			laneEnds.push(0);
		}
		laneEnds[lane] = end;
		out.push({
			task: t,
			top: (start / 60) * HOUR_H,
			height: Math.max(((end - start) / 60) * HOUR_H, 18),
			lane,
			lanes: 0, // 占位，下方统一回填
		});
	}
	const total = Math.max(laneEnds.length, 1);
	for (const b of out) b.lanes = total;
	return out;
}

/** 拖拽落点 → 新的开始/结束时间（保持原时长；原全天任务给默认 1 小时） */
export function droppedTimeRange(
	task: TaskItem,
	hour: number
): { startTime: string; endTime: string } {
	const dur = task.startTime ? durationMin(task) : DEFAULT_DURATION_MIN;
	const start = hour * 60;
	const end = Math.min(start + dur, 23 * 60 + 59);
	return { startTime: toHHMM(start), endTime: toHHMM(end) };
}
