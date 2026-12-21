/**
 * Tasks 插件语法解析/序列化。
 * 解析一行 Markdown 任务文本，提取标题与 emoji 元数据；
 * 序列化时按规范格式重建，保证 Tasks/Dataview 生态可读。
 */
import { TaskItem, fmtDate } from "./types";

const RE_TASK_LINE = /^(\s*)- \[([ xX])\] (.*)$/;
const RE_DUE = /📅 (\d{4}-\d{2}-\d{2})/;
const RE_TIME = /⏰ (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?:\s*-\s*(\d{2}:\d{2}))?/;
const RE_DONE = /✅ (\d{4}-\d{2}-\d{2})/;

/** 解析单行文本，非任务行返回 null */
export function parseTaskLine(
	line: string,
	filePath: string,
	lineIndex: number,
	listName: string
): TaskItem | null {
	const m = line.match(RE_TASK_LINE);
	if (!m) return null;
	const body = m[3];

	const due = body.match(RE_DUE);
	const time = body.match(RE_TIME);
	const doneMark = body.match(RE_DONE);

	// 标题 = 正文剔除所有 emoji 元数据字段
	const title = body
		.replace(RE_DUE, "")
		.replace(RE_TIME, "")
		.replace(RE_DONE, "")
		.replace(/\s{2,}/g, " ")
		.trim();

	return {
		id: `${filePath}:${lineIndex}`,
		filePath,
		lineIndex,
		title,
		done: m[2].toLowerCase() === "x",
		status: m[2].toLowerCase() === "x" ? "已完成" : "未开始",
		dueDate: due ? due[1] : null,
		startTime: time ? time[2] : null,
		endTime: time && time[3] ? time[3] : null,
		completionDate: doneMark ? doneMark[1] : null,
		listName,
		rawLine: line,
		kind: "line",
	};
}

/** 任务 → 规范 Tasks 语法行 */
export function serializeTask(t: TaskItem): string {
	let line = `- [${t.done ? "x" : " "}] ${t.title}`;
	if (t.dueDate) line += ` 📅 ${t.dueDate}`;
	// 时段必须依附日期，避免写出 ⏰ null 的坏数据
	if (t.dueDate && t.startTime) {
		line += ` ⏰ ${t.dueDate} ${t.startTime}`;
		if (t.endTime) line += ` - ${t.endTime}`;
	}
	if (t.done && t.completionDate) line += ` ✅ ${t.completionDate}`;
	return line;
}

/** 生成新任务行（用于快速新建）；可带时段（周视图时间格快建） */
export function buildTaskLine(
	title: string,
	dueDate: string,
	startTime: string | null = null,
	endTime: string | null = null
): string {
	return serializeTask({
		id: "",
		filePath: "",
		lineIndex: -1,
		title,
		done: false,
		status: "未开始",
		dueDate,
		startTime,
		endTime,
		completionDate: null,
		listName: "",
		// 该对象只是 serializeTask 的载体，不进索引、不走写路径，rawLine 无实际含义
		rawLine: "",
		kind: "line",
	});
}

/** 勾选/取消完成。勾选时置 [x] 并自动追加当天为 ✅ 完成日期 */
export function toggledLine(rawLine: string, today: string): string {
	const m = rawLine.match(RE_TASK_LINE);
	if (!m) return rawLine;
	if (m[2].toLowerCase() === "x") {
		// 取消完成：去掉 ✅ 字段，置回 [ ]
		const body = m[3].replace(RE_DONE, "").replace(/\s{2,}/g, " ").trim();
		return `${m[1]}- [ ] ${body}`;
	}
	// 勾选完成：置 [x] 并追加 ✅ 当天（若已有 ✅ 则不重复追加）
	if (RE_DONE.test(m[3])) {
		return `${m[1]}- [x] ${m[3]}`;
	}
	return `${m[1]}- [x] ${m[3]} ✅ ${today}`;
}

/** 修改到期日：替换 📅 字段并同步 ⏰ 内嵌日期；原行无 📅 则追加 */
export function withDueDate(rawLine: string, dueDate: string): string {
	let line = rawLine;
	if (RE_TIME.test(line)) {
		line = line.replace(
			RE_TIME,
			(_m, _d, start: string, end?: string) =>
				`⏰ ${dueDate} ${start}${end ? ` - ${end}` : ""}`
		);
	}
	if (RE_DUE.test(line)) {
		return line.replace(RE_DUE, `📅 ${dueDate}`);
	}
	return `${line} 📅 ${dueDate}`;
}

/** 修改标题：重建行内除标题外的元数据部分 */
export function withTitle(t: TaskItem, newTitle: string): string {
	return serializeTask({ ...t, title: newTitle });
}

/** 修改时间段（null 表示转为全天任务） */
export function withTimeRange(t: TaskItem, start: string | null, end: string | null): string {
	return serializeTask({ ...t, startTime: start, endTime: end });
}

export { fmtDate };
