/**
 * 日历回归测试运行器（方案 C 护栏，2026-11-11）。
 * 用法：npm test
 * 流程：esbuild 打包 regression-cases.ts → 临时 cjs → 执行，退出码 = 用例结果。
 * Tauri 版（dida-tauri）与 Electron 版（dida-app）的 shared 代码保持同步，
 * 本脚本两边各有一份，跑的是各自目录下的源码。
 */
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(os.tmpdir(), `dida-regression-${process.pid}-${Date.now()}.cjs`);

await build({
	entryPoints: [path.join(here, "regression-cases.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	outfile: out,
	logLevel: "silent",
});

try {
	// cases 顶层执行全部用例并按结果 process.exit
	await import(pathToFileURL(out).href);
} finally {
	fs.rmSync(out, { force: true });
}
