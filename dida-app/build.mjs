// esbuild 构建脚本：主进程 + 预加载 + 渲染层
import * as esbuild from "esbuild";

const common = {
	bundle: true,
	sourcemap: "inline",
	logLevel: "info",
};

await esbuild.build({
	...common,
	entryPoints: ["src/main/main.ts"],
	platform: "node",
	external: ["electron"],
	outfile: "dist/main.js",
});

await esbuild.build({
	...common,
	entryPoints: ["src/main/preload.ts"],
	platform: "node",
	external: ["electron"],
	outfile: "dist/preload.js",
});

// 浮窗编辑器内核（CM6）：IIFE 单文件，由 floatWindow.buildHtml 内联进 data:URL 页面
await esbuild.build({
	entryPoints: ["src/main/floatEditor-inline.ts"],
	platform: "browser",
	format: "iife",
	bundle: true,
	minify: true,
	sourcemap: false,
	logLevel: "info",
	outfile: "dist/float-editor.js",
});

await esbuild.build({
	...common,
	entryPoints: ["src/renderer/renderer.ts"],
	platform: "browser",
	outfile: "dist/renderer/renderer.js",
});

// index.html 拷进 dist/renderer/（主进程 loadFile 按 dist 相对路径找）
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
mkdirSync("dist/renderer", { recursive: true });
copyFileSync("src/renderer/index.html", "dist/renderer/index.html");
// 应用图标（gen-icon 已生成则同步进 dist，供托盘/窗口图标使用）
if (existsSync("build/icon.png")) copyFileSync("build/icon.png", "dist/icon.png");

console.log("构建完成");
