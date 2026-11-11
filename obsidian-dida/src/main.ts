/**
 * 插件入口：注册视图、命令、设置页；
 * 启动时构建任务索引，监听 vault 变更。
 */
import { Plugin, WorkspaceLeaf, Notice, TFile } from "obsidian";
import { DidaSettings, DEFAULT_SETTINGS, DidaSettingTab } from "./settings";
import { TaskIndex } from "./taskIndex";
import { MemoStore } from "./memoStore";
import { CalendarView, VIEW_TYPE_CALENDAR } from "./calendarView";
import { MemoListView, VIEW_TYPE_MEMO } from "./memoListView";
import { FloatManager } from "./floatWindow";

export default class DidaPlugin extends Plugin {
	settings: DidaSettings;
	taskIndex: TaskIndex;
	memoStore: MemoStore;
	floatManager: FloatManager;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.taskIndex = new TaskIndex(this.app);
		this.memoStore = new MemoStore(this.app, this.settings.memoFolder);
		this.floatManager = new FloatManager(this.app);
		this.floatManager.getMemoFolder = () => this.settings.memoFolder;
		this.floatManager.getBounds = (path) => this.settings.floatBounds[path];
		this.floatManager.setBounds = (path, b) => {
			this.settings.floatBounds[path] = b;
			void this.saveSettings();
		};

		this.registerView(VIEW_TYPE_CALENDAR, (leaf) => new CalendarView(leaf, this));
		this.registerView(VIEW_TYPE_MEMO, (leaf) => new MemoListView(leaf, this));

		// 左侧功能区入口
		this.addRibbonIcon("calendar", "打开日历", () => void this.activateView(VIEW_TYPE_CALENDAR));
		this.addRibbonIcon("sticky-note", "打开便签", () => void this.activateView(VIEW_TYPE_MEMO));

		this.addCommand({
			id: "open-calendar",
			name: "打开日历",
			callback: () => void this.activateView(VIEW_TYPE_CALENDAR),
		});
		this.addCommand({
			id: "open-memos",
			name: "打开便签列表",
			callback: () => void this.activateView(VIEW_TYPE_MEMO),
		});
		// F24：快捷键新建便签
		this.addCommand({
			id: "new-memo",
			name: "新建便签",
			callback: () => void this.createMemo(),
		});
		// F24 增强：新建并直接以置顶浮窗打开
		this.addCommand({
			id: "new-memo-float",
			name: "新建便签并浮窗显示",
			callback: () => void this.createMemo(true),
		});
		// F22/F23：便签浮窗显隐（置顶于所有窗口）
		this.addCommand({
			id: "toggle-memo-float",
			name: "显示/隐藏便签浮窗",
			callback: () => void this.floatManager.toggleAll(),
		});
		this.addCommand({
			id: "float-current-memo",
			name: "浮窗显示当前便签",
			callback: () => {
				const file = this.app.workspace.getActiveFile();
				if (file instanceof TFile) void this.floatManager.show(file.path);
				else new Notice("当前没有打开的便签文件");
			},
		});
		// 诊断：确认 Electron remote 环境是否支持浮窗与全局快捷键
		this.addCommand({
			id: "diagnose-float",
			name: "诊断浮窗支持情况",
			callback: () => {
				const w = window as unknown as { require?: NodeRequire };
				const parts: string[] = [];
				parts.push(`window.require: ${typeof w.require === "function" ? "✅ 存在" : "❌ 不存在"}`);
				if (typeof w.require === "function") {
					try {
						const electron = w.require("electron") as { remote?: unknown };
						parts.push(`electron 模块: ✅, electron.remote: ${electron.remote ? "✅" : "❌"}`);
					} catch (e) {
						parts.push(`electron 模块: ❌ ${e instanceof Error ? e.message : e}`);
					}
					try {
						const remote = w.require("@electron/remote") as { BrowserWindow?: unknown };
						parts.push(`@electron/remote: ${remote?.BrowserWindow ? "✅ 可用" : "❌ 无 BrowserWindow"}`);
					} catch (e) {
						parts.push(`@electron/remote: ❌ ${e instanceof Error ? e.message : e}`);
					}
				}
				// 全局快捷键状态
				const gs = this.floatManager.diagnoseHotkey(this.settings.globalToggleHotkey);
				parts.push(`globalShortcut 模块: ${gs.moduleAvailable ? "✅ 可用" : "❌ 不可用"}`);
				parts.push(`配置键位: ${this.settings.globalToggleHotkey || "（空=未启用）"}`);
				parts.push(`已注册: ${gs.registered ? "✅ 是" : "❌ 否（启动时注册失败或被占用）"}`);
				parts.push(`注册后端: ${gs.backend}`);
				parts.push(`最近触发: ${gs.lastTrigger}`);
				const msg = parts.join("\n");
				console.log("[dida] 浮窗诊断:\n" + msg);
				new Notice(msg, 12000);
			},
		});
		this.addCommand({
			id: "reregister-global-hotkey",
			name: "重新注册全局快捷键",
			callback: () => void this.registerGlobalHotkey(),
		});

		this.addSettingTab(new DidaSettingTab(this.app, this));

		// vault 变更 → 任务索引重建
		this.registerEvent(this.app.vault.on("modify", () => this.taskIndex.onVaultEvent()));
		this.registerEvent(this.app.vault.on("create", () => this.taskIndex.onVaultEvent()));
		this.registerEvent(this.app.vault.on("delete", () => this.taskIndex.onVaultEvent()));
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				this.taskIndex.onVaultEvent();
				// 便签改名：迁移浮窗与位置记忆
				if (file instanceof TFile && file.path.startsWith(this.settings.memoFolder + "/")) {
					void this.floatManager.migrateRename(oldPath, file.path);
					if (this.settings.floatBounds[oldPath]) {
						this.settings.floatBounds[file.path] = this.settings.floatBounds[oldPath];
						delete this.settings.floatBounds[oldPath];
						void this.saveSettings();
					}
					if (this.settings.lastFloatMemo === oldPath) {
						this.settings.lastFloatMemo = file.path;
					}
				}
			})
		);

		this.app.workspace.onLayoutReady(() => {
			void this.taskIndex.build();
			void this.registerGlobalHotkey();
		});
	}

	async onunload(): Promise<void> {
		await this.floatManager?.unregisterGlobalHotkey();
		this.floatManager?.closeAll();
	}

	/** 注册/重注册系统级全局快捷键（设置页改键后也会调用） */
	async registerGlobalHotkey(): Promise<void> {
		const err = await this.floatManager.registerGlobalHotkey(
			this.settings.globalToggleHotkey
		);
		if (err) new Notice(`[滴答便签] 全局快捷键未生效：${err}`);
	}

	async activateView(viewType: string): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(viewType)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) leaf = workspace.getLeaf(true);
			await leaf.setViewState({ type: viewType, active: true });
		}
		workspace.revealLeaf(leaf);
	}

	private async createMemo(asFloat = false): Promise<void> {
		this.memoStore.setFolder(this.settings.memoFolder);
		try {
			const path = await this.memoStore.create();
			if (!path) return;
			this.settings.lastFloatMemo = path;
			if (asFloat) {
				await this.floatManager.show(path);
				return;
			}
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) {
				await this.app.workspace.getLeaf(true).openFile(file);
			}
		} catch (e) {
			console.error("[dida] 新建便签失败", e);
			new Notice(`新建便签失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	/** 便签重命名（列表右键入口）：走官方 renameFile，自动维护索引与链接 */
	async renameMemo(oldPath: string, name: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(oldPath);
		if (!(file instanceof TFile)) return;
		const safe = name.replace(/[\\/:*?"<>|]/g, "-").trim();
		if (!safe) {
			new Notice("名称不能为空");
			return;
		}
		const dir = oldPath.slice(0, oldPath.lastIndexOf("/"));
		const newPath = `${dir}/${safe}.md`;
		if (newPath === oldPath) return;
		if (this.app.vault.getAbstractFileByPath(newPath)) {
			new Notice("同名便签已存在");
			return;
		}
		try {
			await this.app.fileManager.renameFile(file, newPath);
		} catch (e) {
			console.error("[dida] 重命名失败", e);
			new Notice(`重命名失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.memoStore?.setFolder(this.settings.memoFolder);
	}
}
