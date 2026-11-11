/**
 * 便签列表视图（FR-3 F15–F18 基础版）。
 * 卡片流：标题 + 正文预览 + 更新时间 + 标签筛选 + 颜色标识；
 * 点击卡片用 Obsidian 原生编辑器打开。
 */
import { ItemView, Menu, WorkspaceLeaf, TFile } from "obsidian";
import type DidaPlugin from "./main";
import { MemoItem } from "./types";

export const VIEW_TYPE_MEMO = "dida-memo-view";

export class MemoListView extends ItemView {
	plugin: DidaPlugin;
	private memos: MemoItem[] = [];
	private activeTag: string | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: DidaPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_MEMO;
	}
	getDisplayText(): string {
		return "便签";
	}
	getIcon(): string {
		return "sticky-note";
	}

	async onOpen(): Promise<void> {
		this.registerEvent(this.app.vault.on("modify", () => void this.refresh()));
		this.registerEvent(this.app.vault.on("create", () => void this.refresh()));
		this.registerEvent(this.app.vault.on("delete", () => void this.refresh()));
		await this.refresh();
	}

	async onClose(): Promise<void> {
		// ItemView 自动注销 registerEvent
	}

	private async refresh(): Promise<void> {
		this.memos = await this.plugin.memoStore.list();
		this.render();
	}

	render(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("dida-memo");

		root.createDiv({ cls: "dida-memo-toolbar" }, (bar) => {
			bar.createEl("span", { text: "便签", cls: "dida-memo-title" });
			const addBtn = bar.createEl("button", {
				text: "＋ 新建便签",
				cls: "dida-memo-add mod-cta",
			});
			addBtn.onclick = () => void this.createMemo();
		});

		// 标签筛选
		const allTags = [...new Set(this.memos.flatMap((m) => m.tags))].sort();
		if (allTags.length > 0) {
			root.createDiv({ cls: "dida-memo-tags" }, (row) => {
				const all = row.createEl("button", {
					text: "全部",
					cls: "dida-memo-tag" + (this.activeTag === null ? " is-active" : ""),
				});
				all.onclick = () => {
					this.activeTag = null;
					this.render();
				};
				for (const tag of allTags) {
					const btn = row.createEl("button", {
						text: "#" + tag,
						cls: "dida-memo-tag" + (this.activeTag === tag ? " is-active" : ""),
					});
					btn.onclick = () => {
						this.activeTag = this.activeTag === tag ? null : tag;
						this.render();
					};
				}
			});
		}

		const shown = this.activeTag
			? this.memos.filter((m) => m.tags.includes(this.activeTag!))
			: this.memos;

		if (shown.length === 0) {
			root.createDiv({
				text: this.memos.length === 0 ? "还没有便签，点击右上角新建" : "该标签下没有便签",
				cls: "dida-memo-empty",
			});
			return;
		}

		const grid = root.createDiv({ cls: "dida-memo-grid" });
		for (const memo of shown) {
			const card = grid.createDiv({ cls: "dida-memo-card", attr: { "data-path": memo.filePath } });
			if (memo.color) {
				card.style.setProperty("--memo-color", memo.color);
				card.addClass("has-color");
			}
			card.createDiv({ text: memo.title, cls: "dida-memo-card-title" });
			if (memo.preview) card.createDiv({ text: memo.preview, cls: "dida-memo-card-preview" });
			card.createDiv({ cls: "dida-memo-card-footer" }, (f) => {
				f.createSpan({
					text: this.formatTime(memo.mtime),
					cls: "dida-memo-card-time",
				});
				for (const tag of memo.tags.slice(0, 3)) {
					f.createSpan({ text: "#" + tag, cls: "dida-memo-card-tag" });
				}
			});

			card.onclick = () => void this.openMemo(memo.filePath);
			card.oncontextmenu = (e) => {
				e.preventDefault();
				new Menu()
					.addItem((item) =>
						item.setTitle("置顶浮窗显示").setIcon("picture-in-picture-2").onClick(() => {
							void this.plugin.floatManager.show(memo.filePath);
						})
					)
					.addItem((item) =>
						item.setTitle("重命名").setIcon("pencil").onClick(() => {
							this.startRename(card, memo);
						})
					)
					.addItem((item) =>
						item.setTitle("删除便签").setIcon("trash").onClick(() => {
							void this.plugin.memoStore.remove(memo.filePath).then(() => this.refresh());
						})
					)
					.showAtMouseEvent(e);
			};
		}
	}

	private async createMemo(): Promise<void> {
		const path = await this.plugin.memoStore.create();
		if (path) await this.openMemo(path);
	}

	/** 卡片内联重命名：Enter 提交，Esc 取消，失焦即提交 */
	private startRename(card: HTMLElement, memo: MemoItem): void {
		const currentName = memo.filePath.split("/").pop()!.replace(/\.md$/, "");
		card.textContent = "";
		card.onclick = null;
		const input = card.createEl("input", {
			value: currentName,
			cls: "dida-memo-rename",
		});
		input.focus();
		input.select();
		let done = false;
		const commit = () => {
			if (done) return;
			done = true;
			const name = input.value.trim();
			if (name && name !== currentName) {
				void this.plugin.renameMemo(memo.filePath, name);
			} else {
				this.render();
			}
		};
		input.onkeydown = (e) => {
			e.stopPropagation();
			if (e.key === "Enter") commit();
			if (e.key === "Escape") {
				done = true;
				this.render();
			}
		};
		input.onblur = () => commit();
	}

	private async openMemo(filePath: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (file instanceof TFile) {
			await this.app.workspace.getLeaf(true).openFile(file);
		}
	}

	private formatTime(mtime: number): string {
		const d = new Date(mtime);
		const now = new Date();
		const sameDay = d.toDateString() === now.toDateString();
		const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
		if (sameDay) return hm;
		return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
	}
}
