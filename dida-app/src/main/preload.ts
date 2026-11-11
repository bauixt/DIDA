/**
 * 预加载：向渲染层暴露受控的 IPC 接口（contextIsolation 开启）。
 */
import { contextBridge, ipcRenderer } from "electron";

const api = {
	getSettings: () => ipcRenderer.invoke("settings:get"),
	setSettings: (patch: unknown) => ipcRenderer.invoke("settings:set", patch),
	chooseRoot: () => ipcRenderer.invoke("dir:chooseRoot"),
	listFiles: () => ipcRenderer.invoke("files:list"),
	listDirs: () => ipcRenderer.invoke("dirs:list"),
	readFile: (rel: string) => ipcRenderer.invoke("file:read", rel),
	writeFile: (rel: string, content: string) => ipcRenderer.invoke("file:write", rel, content),
	createFile: (rel: string, content: string) => ipcRenderer.invoke("file:create", rel, content),
	renameFile: (oldRel: string, newRel: string) => ipcRenderer.invoke("file:rename", oldRel, newRel),
	deleteFile: (rel: string) => ipcRenderer.invoke("file:delete", rel),
	showFloat: (rel: string) => ipcRenderer.invoke("float:show", rel),
	toggleFloats: () => ipcRenderer.invoke("float:toggleAll"),
	setMemoArchived: (rel: string, archived: boolean) =>
		ipcRenderer.invoke("memo:setArchived", rel, archived),
	openRoot: () => ipcRenderer.invoke("shell:openRoot"),
	onFilesChanged: (cb: () => void) => {
		ipcRenderer.on("files-changed", cb);
	},
	onNotify: (cb: (msg: string) => void) => {
		ipcRenderer.on("notify", (_e, msg) => cb(msg));
	},
};

export type DidaApi = typeof api;

contextBridge.exposeInMainWorld("dida", api);
