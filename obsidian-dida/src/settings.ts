import { App, PluginSettingTab, Setting } from "obsidian";
import type DidaPlugin from "./main";

export interface DidaSettings {
	/** 便签目录（vault 相对路径） */
	memoFolder: string;
	/** 快速新建任务的收件箱文件 */
	taskInboxFile: string;
	/** 日历默认显示已完成任务 */
	showCompleted: boolean;
	/** 周起始日：1=周一 0=周日 */
	weekStart: 0 | 1;
	/** 便签浮窗位置尺寸（按文件路径记忆） */
	floatBounds: Record<string, { x?: number; y?: number; width: number; height: number }>;
	/** 最近一次浮窗显示的便签（F22 重新唤出用） */
	lastFloatMemo: string;
	/** 系统级全局快捷键（显隐便签浮窗），Electron accelerator 格式；空 = 不启用 */
	globalToggleHotkey: string;
	/** 日历视图模式：月视图 / 周视图 */
	calendarMode: "month" | "week";
}

export const DEFAULT_SETTINGS: DidaSettings = {
	memoFolder: "Notes",
	taskInboxFile: "Tasks.md",
	showCompleted: true,
	weekStart: 1,
	floatBounds: {},
	lastFloatMemo: "",
	globalToggleHotkey: "Alt+Shift+Q",
	calendarMode: "month",
};

export class DidaSettingTab extends PluginSettingTab {
	plugin: DidaPlugin;

	constructor(app: App, plugin: DidaPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("便签目录")
			.setDesc("便签 Markdown 文件存放的目录（vault 相对路径）")
			.addText((t) =>
				t.setValue(this.plugin.settings.memoFolder).onChange(async (v) => {
					this.plugin.settings.memoFolder = v.trim() || "Notes";
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("任务收件箱文件")
			.setDesc("日历快速新建的任务将追加到此文件（vault 相对路径）")
			.addText((t) =>
				t.setValue(this.plugin.settings.taskInboxFile).onChange(async (v) => {
					this.plugin.settings.taskInboxFile = v.trim() || "Tasks.md";
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("显示已完成任务")
			.setDesc("日历中已完成任务置灰划线显示")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.showCompleted).onChange(async (v) => {
					this.plugin.settings.showCompleted = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("全局快捷键：显隐便签浮窗")
			.setDesc(
				"系统级快捷键，任何应用聚焦时按下都生效（Electron 格式，如 CommandOrControl+Shift+M）。留空关闭。与其他软件冲突时注册会失败，请换键。"
			)
			.addText((t) =>
				t.setValue(this.plugin.settings.globalToggleHotkey).onChange(async (v) => {
					this.plugin.settings.globalToggleHotkey = v.trim();
					await this.plugin.saveSettings();
					await this.plugin.registerGlobalHotkey();
				})
			);
	}
}
