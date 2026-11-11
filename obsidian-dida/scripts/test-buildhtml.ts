/**
 * 编译期检查：调用 FloatManager.buildHtml 生成浮窗 HTML，
 * 提取 <script> 段用 vm.Script 做语法编译（抓模板转义错误），
 * 并断言关键功能点存在。
 */
import { FloatManager } from "../src/floatWindow";

const fm = new FloatManager({} as never) as unknown as {
	buildHtml(c: string, o: number, b: string, t: string, a: string, v: string): string;
};
const html = fm.buildHtml(
	"#2b2b2b",
	60,
	"第一行\n第二行 ![[img.png]]",
	"测试便签",
	"D:/vault/Notes/测试便签.md",
	"Notes/测试便签.md"
);
require("fs").writeFileSync("d:/tmp/float-test.html", html);

const m = html.match(/<script>([\s\S]*)<\/script>/);
if (!m) throw new Error("未找到 <script> 段");
// 语法编译：模板转义出错（如 \/ 被吞）会在这里抛出行号
new (require("vm").Script)(m[1]);

const checks: Array<[string, boolean]> = [
	["__didaPath 标记", html.includes("__didaPath")],
	["renameinput 改名输入框", html.includes("renameinput")],
	["renameSync 改名", html.includes("renameSync")],
	["非法字符净化正则", html.includes('[\\\\/:*?"<>|]')],
	["md 后缀正则", html.includes("\\.md$")],
	["滚动条自动隐藏", html.includes("scrolling")],
	["vaultPath 注入", html.includes("Notes/测试便签.md")],
	["无 updateTitle 残留", !html.includes("updateTitle")],
];
let ok = true;
for (const [name, pass] of checks) {
	console.log((pass ? "✓ " : "✗ ") + name);
	if (!pass) ok = false;
}
console.log("script 语法编译 OK，长度", m[1].length);
if (!ok) process.exit(1);
