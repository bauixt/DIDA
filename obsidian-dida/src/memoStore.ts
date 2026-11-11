/**
 * 便签数据层：扫描便签目录下的 Markdown 文件，
 * 从 frontmatter 读取标签/颜色/透明度，首行作为标题。
 */
import { App, TFile } from "obsidian";
import { MemoItem } from "./types";

const PREVIEW_LEN = 80;

export class MemoStore {
	private app: App;
	folder: string;

	constructor(app: App, folder: string) {
		this.app = app;
		this.folder = folder;
	}

	setFolder(folder: string): void {
		this.folder = folder;
	}

	async list(): Promise<MemoItem[]> {
		const files = this.app.vault
			.getMarkdownFiles()
			.filter((f) => f.path.startsWith(this.folder + "/"));
		const memos: MemoItem[] = [];
		for (const file of files) {
			memos.push(await this.readMemo(file));
		}
		// 按更新时间倒序
		memos.sort((a, b) => b.mtime - a.mtime);
		return memos;
	}

	private async readMemo(file: TFile): Promise<MemoItem> {
		const content = await this.app.vault.cachedRead(file);
		const lines = content.split("\n");

		// frontmatter 解析（用 metadataCache，兼容用户手写 frontmatter）
		const cache = this.app.metadataCache.getFileCache(file);
		const fm = cache?.frontmatter || {};
		const tags: string[] = Array.isArray(fm.tags)
			? fm.tags.map(String)
			: typeof fm.tags === "string"
				? [fm.tags]
				: [];
		const color = typeof fm.color === "string" ? fm.color : "";
		const opacity = typeof fm.opacity === "number" ? fm.opacity : 100;

		// 正文：跳过 frontmatter
		let bodyStart = 0;
		if (lines[0]?.trim() === "---") {
			const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
			bodyStart = end > 0 ? end + 1 : 0;
		}
		const bodyLines = lines.slice(bodyStart);

		// 标题 = 文件名（与浮窗标题栏一致，所见即所得）；预览 = 正文全文
		const title = file.basename || "无标题便签";
		const preview = bodyLines
			.join(" ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, PREVIEW_LEN);

		return {
			filePath: file.path,
			title,
			preview,
			mtime: file.stat.mtime,
			tags,
			color,
			opacity,
		};
	}

	/** 新建便签并返回文件路径；目录不存在时自动创建 */
	async create(): Promise<string | null> {
		const now = new Date();
		const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(
			now.getDate()
		).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(
			now.getMinutes()
		).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
		const path = `${this.folder}/便签-${stamp}.md`;

		// 目录不存在时先建目录，否则 vault.create 会抛错
		if (!this.app.vault.getAbstractFileByPath(this.folder)) {
			await this.app.vault.createFolder(this.folder);
		}

		const content = ["---", "tags: []", 'color: "#1c2733"', "opacity: 60", "---", "", ""].join("\n");
		const file = await this.app.vault.create(path, content);
		return file.path;
	}

	async remove(filePath: string): Promise<void> {
		const f = this.app.vault.getAbstractFileByPath(filePath);
		if (f instanceof TFile) await this.app.vault.delete(f);
	}
}
