/**
 * 核心数据模型（自 Obsidian 插件平移，零改动）。
 * 卡片统一模型（M3）：首行 Tasks 语法（完成/日期/时段）+ 正文 + frontmatter（外观）。
 */

export type TaskKind = "line" | "memo";

/** 任务四态（中文值，直接写进 frontmatter status） */
export const MEMO_STATUSES = ["未开始", "进行中", "已完成", "已放弃"] as const;
export type MemoStatus = (typeof MEMO_STATUSES)[number];

export interface TaskItem {
	/** 唯一标识：任务行 = `${filePath}:${lineIndex}`；便签任务 = `${filePath}#memo` */
	id: string;
	filePath: string;
	/** 任务行的行号（0 起）；便签任务（frontmatter 级）为 -1 */
	lineIndex: number;
	title: string;
	/** 完成态（便签任务 = status === "已完成"） */
	done: boolean;
	/** 四态；任务行任务由 done 推导（未开始/已完成） */
	status: MemoStatus;
	/** 到期日 YYYY-MM-DD，无则为 null（不出现在日历） */
	dueDate: string | null;
	/** 时间段 HH:mm，无则为 null（全天任务） */
	startTime: string | null;
	endTime: string | null;
	/** 完成日期 YYYY-MM-DD */
	completionDate: string | null;
	/** 清单名 = 上级文件夹名，根目录文件为 "Inbox" */
	listName: string;
	/** 解析时的原始行快照（便签任务为空串） */
	rawLine: string;
	/** 来源：任务行 / 便签属性 */
	kind: TaskKind;
}

/** 是否「结束态」（已完成或已放弃）：日历划线置灰，被「隐藏已完成」一并过滤 */
export function isTaskEnded(t: TaskItem): boolean {
	return t.status === "已完成" || t.status === "已放弃";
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

/** 便签默认外观（用户指定：深蓝灰 + 80% 透明度） */
export const DEFAULT_MEMO_COLOR = "#1c2733";
export const DEFAULT_MEMO_OPACITY = 80;

/** 已归档便签的收纳目录（数据根目录下，固定名）：归档 = 文件移入 `_archive/<原相对路径>` */
export const ARCHIVE_DIR = "_archive";

/** 路径是否位于收纳目录内（路径即归档状态，frontmatter 无需额外标记） */
export function isArchivedRel(rel: string): boolean {
	return rel === ARCHIVE_DIR || rel.startsWith(ARCHIVE_DIR + "/");
}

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
