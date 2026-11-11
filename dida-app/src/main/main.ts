/**
 * dida-app 主进程：主窗口、托盘、系统级全局快捷键、设置存储、便签 IPC。
 * 数据 = 用户选定的根目录下的普通 Markdown 文件（无云，全本地）。
 */
import {
	app,
	BrowserWindow,
	Tray,
	Menu,
	dialog,
	globalShortcut,
	ipcMain,
	nativeImage,
	shell,
} from "electron";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { FloatManager } from "./floatWindow";
import { ARCHIVE_DIR, isArchivedRel } from "../shared/types";

interface DidaSettings {
	/** 数据根目录（首次启动选择，设置里可改） */
	dataRoot: string;
	/** 系统级全局快捷键：便签浮窗显隐 */
	globalToggleHotkey: string;
	/** 系统级全局快捷键：快捷新建便签并弹出浮窗 */
	globalNewMemoHotkey: string;
	/** 主窗口外观主题："dark" | "light" | "system"（跟随系统） */
	theme: string;
	/** 浮窗位置记忆 */
	floatBounds: Record<string, { x?: number; y?: number; width: number; height: number }>;
	/** 最近一次浮窗便签 */
	lastFloatMemo: string;
	/** 最近一次使用的外观（新便签沿用，避免每次重调） */
	lastLook: { color?: string; opacity?: number };
}

const DEFAULTS: DidaSettings = {
	dataRoot: "",
	globalToggleHotkey: "Alt+Shift+Q",
	globalNewMemoHotkey: "Alt+Shift+N",
	theme: "system",
	floatBounds: {},
	lastFloatMemo: "",
	lastLook: {},
};

let settings: DidaSettings;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
const floats = new FloatManager();

const settingsFile = () => path.join(app.getPath("userData"), "dida-settings.json");

function loadSettings(): DidaSettings {
	try {
		return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), "utf8")) };
	} catch {
		return { ...DEFAULTS };
	}
}

function saveSettings(): void {
	fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
	fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

function withinRoot(p: string): boolean {
	const rel = path.relative(settings.dataRoot, p);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** 扫描根目录下全部 .md（递归），返回相对路径 */
function listMarkdown(dir: string, base = ""): string[] {
	const out: string[] = [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		if (e.name.startsWith(".")) continue;
		const abs = path.join(dir, e.name);
		const rel = base ? `${base}/${e.name}` : e.name;
		if (e.isDirectory()) out.push(...listMarkdown(abs, rel));
		else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(rel);
	}
	return out;
}

function registerGlobalHotkey(): void {
	globalShortcut.unregisterAll();
	const binds: [string, string, () => void][] = [
		[settings.globalToggleHotkey, "便签显隐", () => void floats.toggleAll()],
		[settings.globalNewMemoHotkey, "快捷新建便签", () => void floats.createQuick()],
	];
	for (const [acc, name, fn] of binds) {
		if (!acc) continue;
		const ok = globalShortcut.register(acc, fn);
		if (!ok) {
			console.warn(`全局快捷键 ${acc}（${name}）注册失败（被占用），请到设置里换键`);
			mainWindow?.webContents.send(
				"notify",
				`全局快捷键 ${acc}（${name}）注册失败：被其他软件占用，请在设置里换一个键`
			);
		}
	}
}

function createMainWindow(): void {
	mainWindow = new BrowserWindow({
		width: 1100,
		height: 760,
		minWidth: 720,
		minHeight: 480,
		title: "DIDA",
		icon: appIcon(),
		autoHideMenuBar: true,
		webPreferences: {
			preload: path.join(__dirname, "preload.js"),
			contextIsolation: true,
			nodeIntegration: false,
		},
	});
	mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
	mainWindow.on("close", (e) => {
		// 点 × 最小化到托盘，不退出（托盘菜单里真正退出）
		if (!(app as unknown as { quitting?: boolean }).quitting) {
			e.preventDefault();
			mainWindow?.hide();
		}
	});
}

/** 应用图标：dist/icon.png（build 时由 scripts/gen-icon.mjs 从 app_icon.svg 生成） */
function appIcon(): Electron.NativeImage {
	try {
		const p = path.join(__dirname, "icon.png");
		if (fs.existsSync(p)) return nativeImage.createFromPath(p);
	} catch {
		/* 落到空图标 */
	}
	return nativeImage.createEmpty();
}

function createTray(): void {
	tray = new Tray(appIcon());
	tray.setToolTip("DIDA");
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: "显示主窗口", click: () => { mainWindow?.show(); mainWindow?.focus(); } },
			{ label: "显示/隐藏便签浮窗", click: () => void floats.toggleAll() },
			{ type: "separator" },
			{
				label: "退出",
				click: () => {
					(app as unknown as { quitting?: boolean }).quitting = true;
					app.quit();
				},
			},
		])
	);
	tray.on("click", () => {
		if (mainWindow?.isVisible()) mainWindow.hide();
		else { mainWindow?.show(); mainWindow?.focus(); }
	});
}

function registerIpc(): void {
	ipcMain.handle("settings:get", () => settings);
	ipcMain.handle("settings:set", (_e, patch: Partial<DidaSettings>) => {
		settings = { ...settings, ...patch };
		saveSettings();
		registerGlobalHotkey();
		return settings;
	});
	ipcMain.handle("dir:chooseRoot", async () => {
		const r = await dialog.showOpenDialog({
			title: "选择数据根目录（任务与便签将保存在这里）",
			properties: ["openDirectory", "createDirectory"],
		});
		if (r.canceled || !r.filePaths[0]) return null;
		settings.dataRoot = r.filePaths[0];
		saveSettings();
		return settings.dataRoot;
	});
	// 便签/任务文件 CRUD（路径一律限定在根目录内）
	ipcMain.handle("files:list", async () => {
		const out: { rel: string; mtime: number }[] = [];
		for (const rel of listMarkdown(settings.dataRoot)) {
			try {
				out.push({ rel, mtime: fs.statSync(path.join(settings.dataRoot, rel)).mtimeMs });
			} catch {
				/* 文件刚好被删，跳过 */
			}
		}
		return out;
	});
	ipcMain.handle("file:read", async (_e, rel: string) => {
		const abs = path.join(settings.dataRoot, rel);
		if (!withinRoot(abs)) throw new Error("路径越界");
		return await fsp.readFile(abs, "utf8");
	});
	ipcMain.handle("file:write", async (_e, rel: string, content: string) => {
		const abs = path.join(settings.dataRoot, rel);
		if (!withinRoot(abs)) throw new Error("路径越界");
		await fsp.mkdir(path.dirname(abs), { recursive: true });
		await fsp.writeFile(abs, content, "utf8");
		return true;
	});
	ipcMain.handle("file:create", async (_e, rel: string, content: string) => {
		const abs = path.join(settings.dataRoot, rel);
		if (!withinRoot(abs)) throw new Error("路径越界");
		if (fs.existsSync(abs)) throw new Error("同名文件已存在");
		await fsp.mkdir(path.dirname(abs), { recursive: true });
		await fsp.writeFile(abs, content, "utf8");
		return true;
	});
	ipcMain.handle("file:rename", async (_e, oldRel: string, newRel: string) => {
		const o = path.join(settings.dataRoot, oldRel);
		const n = path.join(settings.dataRoot, newRel);
		if (!withinRoot(o) || !withinRoot(n)) throw new Error("路径越界");
		if (fs.existsSync(n)) throw new Error("同名文件已存在");
		await fsp.mkdir(path.dirname(n), { recursive: true });
		await fsp.rename(o, n);
		return true;
	});
	ipcMain.handle("file:delete", async (_e, rel: string) => {
		const abs = path.join(settings.dataRoot, rel);
		if (!withinRoot(abs)) throw new Error("路径越界");
		await fsp.unlink(abs);
		return true;
	});
	// 归档/恢复便签：文件移入/移出 _archive/ 收纳目录（路径即归档状态）。
	// 目标被同名文件占用时自动加 -2/-3 后缀；归档时销毁浮窗（位置记忆留在原 rel 键）。
	ipcMain.handle("memo:setArchived", async (_e, rel: string, archived: boolean) => {
		const root = settings.dataRoot;
		let oldRel: string;
		let newRel: string;
		if (archived) {
			if (isArchivedRel(rel)) throw new Error("该便签已归档");
			oldRel = rel;
			newRel = `${ARCHIVE_DIR}/${rel}`;
		} else {
			if (!isArchivedRel(rel)) throw new Error("该便签不在归档目录中");
			oldRel = rel;
			newRel = rel.slice(ARCHIVE_DIR.length + 1);
		}
		const o = path.join(root, oldRel);
		if (!withinRoot(o)) throw new Error("路径越界");
		if (!fs.existsSync(o)) throw new Error("便签不存在");
		let n = path.join(root, newRel);
		if (!withinRoot(n)) throw new Error("路径越界");
		if (fs.existsSync(n)) {
			const dir = path.dirname(n);
			const ext = path.extname(n);
			const stem = path.basename(n, ext);
			let i = 2;
			while (fs.existsSync((n = path.join(dir, `${stem}-${i}${ext}`)))) i++;
		}
		fs.mkdirSync(path.dirname(n), { recursive: true });
		// 先销毁浮窗再移动文件（destroy 触发 close 事件存 bounds → 原 rel 键）
		floats.closeByPath(oldRel);
		await fsp.rename(o, n);
		if (archived && settings.lastFloatMemo === oldRel) {
			settings.lastFloatMemo = "";
			saveSettings();
		}
		return path.relative(root, n).split(path.sep).join("/");
	});
	ipcMain.handle("dirs:list", () => {
		// 根目录下的一级/二级文件夹（创建时可选的目标清单）
		const out: string[] = [""];
		const walk = (dir: string, base: string, depth: number) => {
			if (depth > 2) return;
			let entries: fs.Dirent[];
			try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
			for (const e of entries) {
				if (!e.isDirectory() || e.name.startsWith(".") || e.name === ARCHIVE_DIR) continue;
				const rel = base ? `${base}/${e.name}` : e.name;
				out.push(rel);
				walk(path.join(dir, e.name), rel, depth + 1);
			}
		};
		walk(settings.dataRoot, "", 1);
		return out;
	});
	ipcMain.handle("float:show", (_e, rel: string) => floats.show(rel));
	ipcMain.handle("float:toggleAll", () => floats.toggleAll());
	// 用系统文件管理器打开数据根目录（笔记存储文件夹）
	ipcMain.handle("shell:openRoot", async () => {
		if (!settings.dataRoot) throw new Error("尚未选择数据根目录");
		return await shell.openPath(settings.dataRoot);
	});
	ipcMain.handle("file:watchSupported", () => true);
	// 浮窗窗口控制（独立程序无 @electron/remote，浮窗内嵌脚本走 IPC 按 sender 定位窗口）
	ipcMain.on("float:win:getBounds", (e) => {
		e.returnValue = BrowserWindow.fromWebContents(e.sender)?.getBounds() ?? null;
	});
	ipcMain.on("float:win:setBounds", (e, b: { x?: number; y?: number; width: number; height: number }) => {
		BrowserWindow.fromWebContents(e.sender)?.setBounds(b);
	});
	ipcMain.on("float:win:close", (e) => {
		BrowserWindow.fromWebContents(e.sender)?.close();
	});
	ipcMain.on("float:win:setTitle", (e, t: string) => {
		BrowserWindow.fromWebContents(e.sender)?.setTitle(t);
	});
	// 浮窗改名完成 → 迁移 entries 键，避免列表再开重名浮窗
	ipcMain.on("float:renamed", (_e, oldRel: string, newRel: string) => {
		void floats.migrateRename(oldRel, newRel);
	});
	// 浮窗调整外观 → 记住最近使用的外观（新便签沿用）
	ipcMain.on("float:look", (_e, color: string, opacity: number) => {
		settings.lastLook = { color: color || undefined, opacity };
		saveSettings();
	});
	// 透明窗口最小化在 Windows 上有缩水/闪烁 bug：最小化前记录尺寸，restore 时修复
	ipcMain.on("float:win:minimize", (e) => {
		const win = BrowserWindow.fromWebContents(e.sender);
		if (!win) return;
		const b = win.getBounds();
		win.once("restore", () => {
			try {
				win.setBounds(b);
			} catch {
				/* 修复失败不阻断 */
			}
		});
		win.minimize();
	});
}

// 文件变更 → 通知渲染层刷新（外部编辑/浮窗写盘都能感知）
function startWatcher(): void {
	try {
		fs.watch(settings.dataRoot, { recursive: true }, () => {
			for (const win of BrowserWindow.getAllWindows()) {
				win.webContents.send("files-changed");
			}
		});
	} catch (e) {
		console.warn("文件监视启动失败", e);
	}
}

// 单实例锁：禁止重复启动多份进程。多实例各自维护浮窗登记，而全局快捷键
// 只有一个实例能注册成功——之前双击多次会起多个实例，快捷键管不到别的
// 实例的浮窗（表现为"按快捷键无法隐藏便签"，还会莫名弹出最近便签）。
if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	// 重复启动 → 聚焦已有实例的主窗口（最小化则恢复），不再起新进程
	app.on("second-instance", () => {
		if (!mainWindow) createMainWindow();
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.show();
			mainWindow.focus();
		}
	});
}

app.whenReady().then(async () => {
	settings = loadSettings();
	// 首次启动：选数据根目录
	if (!settings.dataRoot || !fs.existsSync(settings.dataRoot)) {
		const r = await dialog.showOpenDialog({
			title: "欢迎使用 DIDA——先选一个文件夹存放你的任务和便签",
			message: "选择数据根目录",
			properties: ["openDirectory", "createDirectory"],
		});
		if (!r.canceled && r.filePaths[0]) {
			settings.dataRoot = r.filePaths[0];
			saveSettings();
		} else {
			app.quit();
			return;
		}
	}
	floats.init({
		dataRoot: () => settings.dataRoot,
		getBounds: (p) => settings.floatBounds[p],
		setBounds: (p, b) => {
			settings.floatBounds[p] = b;
			saveSettings();
		},
		getHotkey: () => settings.globalToggleHotkey,
		getLook: () => settings.lastLook,
		getLastMemo: () => settings.lastFloatMemo,
		setLastMemo: (p) => {
			settings.lastFloatMemo = p;
			saveSettings();
		},
	});
	registerIpc();
	createMainWindow();
	createTray();
	registerGlobalHotkey();
	startWatcher();
});

app.on("before-quit", () => {
	(app as unknown as { quitting?: boolean }).quitting = true;
	globalShortcut.unregisterAll();
});
app.on("window-all-closed", () => {
	// 托盘常驻：不随窗口关闭退出
});
