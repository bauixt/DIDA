/**
 * 前端构建：esbuild 打包 renderer + float → dist/，html 复制到 dist/。
 * （Tauri frontendDist 指向 ../dist，无 dev server，纯静态。）
 */
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "fs";

mkdirSync("dist", { recursive: true });

await build({
	entryPoints: ["src/renderer/main.ts"],
	bundle: true,
	outfile: "dist/renderer.js",
	format: "iife",
	target: "chrome120",
});

await build({
	entryPoints: ["src/renderer/float.ts"],
	bundle: true,
	outfile: "dist/float.js",
	format: "iife",
	target: "chrome120",
});

// 刚被杀掉的 WebView2 子进程可能仍持有 dist 文件句柄，重试覆盖
let lastErr;
for (let i = 0; i < 20; i++) {
	try {
		rmSync("dist/index.html", { force: true });
		rmSync("dist/float.html", { force: true });
		cpSync("src/renderer/index.html", "dist/index.html");
		cpSync("src/renderer/float.html", "dist/float.html");
		lastErr = null;
		break;
	} catch (e) {
		lastErr = e;
		await new Promise((r) => setTimeout(r, 500));
	}
}
if (lastErr) throw lastErr;
console.log("前端构建完成 → dist/");
