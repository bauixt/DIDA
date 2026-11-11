/**
 * 核心数据模型。
 * 任务使用 Tasks 插件兼容的行内 emoji 语法存储于普通 Markdown 文件：
 *   - [ ] 任务标题 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00 ✅ 2026-09-21
 * 清单 = 任务所在文件的上级文件夹名。
 */

export interface TaskItem {
	/** 唯一标识：`${filePath}:${lineIndex}` */
	id: string;
	filePath: string;
	lineIndex: number;
	title: string;
	done: boolean;
	/** 到期日 YYYY-MM-DD，无则为 null（不出现在日历） */
	dueDate: string | null;
	/** 时间段 HH:mm，无则为 null（全天任务） */
	startTime: string | null;
	endTime: string | null;
	/** 完成日期 YYYY-MM-DD */
	completionDate: string | null;
	/** 清单名 = 上级文件夹名，根目录文件为 "Inbox" */
	listName: string;
}

export interface MemoItem {
	filePath: string;
	title: string;
	preview: string;
	mtime: number;
	tags: string[];
	color: string;
	opacity: number;
}

/** 清单配色板：文件夹名哈希取色，保证同名清单颜色稳定 */
export const LIST_PALETTE = [
	"#e74c3c", "#e67e22", "#f1c40f", "#2ecc71",
	"#1abc9c", "#3498db", "#9b59b6", "#e91e63",
];

export function listColor(listName: string): string {
	let hash = 0;
	for (let i = 0; i < listName.length; i++) {
		hash = (hash * 31 + listName.charCodeAt(i)) | 0;
	}
	return LIST_PALETTE[Math.abs(hash) % LIST_PALETTE.length];
}

/** 本地时区安全的 YYYY-MM-DD 格式化（避免 toISOString 的时区偏移） */
export function fmtDate(d: Date): string {
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${m}-${day}`;
}

export function todayStr(): string {
	return fmtDate(new Date());
}

export function nowTimeStr(): string {
	const d = new Date();
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
