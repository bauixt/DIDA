// 验证 Electron 内嵌浮窗脚本语法：从 dist/main.js 求值 HTML 模板 → 提取 <script> → new Function
const fs = require("fs");
const vm = require("vm");
const src = fs.readFileSync(process.argv[2], "utf8");
const i = src.indexOf("<script>");
if (i < 0) { console.error("没找到 <script>"); process.exit(1); }
// 从 <script> 往前找未转义的反引号（模板字符串起点）
let start = -1;
for (let j = i; j >= 0; j--) {
	if (src[j] === "`") { start = j; break; }
}
if (start < 0) { console.error("没找到模板反引号"); process.exit(1); }
// 找配对的结束反引号（跳过 \` 转义）
for (let j = start + 1; j < src.length; j++) {
	if (src[j] === "\\") { j++; continue; }
	if (src[j] === "`") {
		const tpl = src.slice(start, j + 1);
		// 模板插值（如 ${esc(title)}）与脚本语法无关，统一替换为空串再求值
		const html = eval(tpl.replace(/\$\{[^}]*\}/g, "x"));
		const re = /<script[^>]*>([\s\S]*?)<\/script>/g;
		let m, n = 0, bad = 0;
		while ((m = re.exec(html))) {
			const code = m[1];
			if (!code.trim()) continue;
			n++;
			try { new vm.Script(code, { filename: "inline.js" }); } catch (e) {
				bad++;
				console.error("脚本块", n, "语法错误:", e.message);
				const loc = /inline\.js:(\d+)/.exec(String(e.stack));
				if (loc) {
					const ln = +loc[1];
					const lines = code.split("\n");
					for (let k = Math.max(0, ln - 3); k < Math.min(lines.length, ln + 2); k++) {
						console.error((k + 1) + ": " + lines[k]);
					}
				}
			}
		}
		console.log("HTML 长度:", html.length, "| 内嵌脚本块:", n, "个 | 语法错误:", bad, "个");
		process.exit(bad ? 1 : 0);
	}
}
console.error("没找到模板结束反引号");
process.exit(1);
