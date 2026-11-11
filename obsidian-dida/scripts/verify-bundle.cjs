// 验证 main.js 是否包含最新修复（处理 esbuild 的 \uXXXX 转义）
const fs = require("fs");
const s = fs.readFileSync(process.argv[2] || "main.js", "utf8");
const decoded = s.replace(/\\u([0-9a-f]{4})/gi, (m, h) =>
	String.fromCharCode(parseInt(h, 16))
);
const checks = [
	["浮窗代码 setAlwaysOnTop", s.includes("setAlwaysOnTop")],
	["绝对路径修复(getBasePath/getFullPath)", s.includes("getBasePath") && s.includes("getFullPath")],
	["Notice 提示「无法获取 vault 绝对路径」", decoded.includes("无法获取 vault 绝对路径")],
	["全局快捷键 globalShortcut", s.includes("globalShortcut")],
	["全局快捷键多后端 electron.remote", s.includes("electron.remote")],
	["浮窗标题栏改名 renameinput/__didaPath", s.includes("renameinput") && s.includes("__didaPath")],
	["细滚动条自动隐藏 scrolling", s.includes("scrolling")],
	["内联图片引擎 buildEditorDom", s.includes("buildEditorDom")],
	["错误直显条 showErr", s.includes("showErr") || decoded.includes("浮窗错误")],
	["诊断命令", decoded.includes("诊断浮窗支持情况")],
];
let ok = true;
for (const [name, pass] of checks) {
	console.log((pass ? "✓" : "✗") + " " + name);
	if (!pass) ok = false;
}
process.exit(ok ? 0 : 1);
