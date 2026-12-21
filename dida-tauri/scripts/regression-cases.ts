/**
 * 日历回归测试用例（方案 C 护栏，2026-11-11）。
 * 守护目标：迭代日历功能时绝不破坏便签数据。
 * 覆盖：Tasks 语法解析 / 序列化 round-trip / 行内编辑函数 / 行级写保护。
 * 跑法：npm test（由 regression.test.mjs 用 esbuild 打包后执行）。
 *
 * 红线：改 📅/⏰/✅ 语法格式、serializeTask 输出、rewriteLine/lineMatches 时，
 *      本文件用例必须同步更新并全绿，否则不得交付。
 */
import {
	parseTaskLine,
	serializeTask,
	toggledLine,
	withDueDate,
	withTitle,
	withTimeRange,
	buildTaskLine,
} from "../src/shared/taskParser";
import { TaskIndexFs, parseMemoTask } from "../src/renderer/taskIndexFs";
import type { TaskItem } from "../src/shared/types";

// ---------- mock dida 全局（TaskIndexFs 写路径只依赖 readFile/writeFile） ----------
let files = new Map<string, string>();
const writes: { rel: string; content: string }[] = [];
(globalThis as unknown as { dida: unknown }).dida = {
	listFiles: async () => [],
	readFile: async (rel: string) => {
		const c = files.get(rel);
		if (c === undefined) throw new Error(`ENOENT: ${rel}`);
		return c;
	},
	writeFile: async (rel: string, content: string) => {
		files.set(rel, content);
		writes.push({ rel, content });
	},
	createFile: async () => {},
	renameFile: async () => {},
};

let passed = 0;
let failed = 0;

function ok(cond: boolean, label: string): void {
	if (cond) {
		passed++;
	} else {
		failed++;
		console.error(`  ✗ ${label}`);
	}
}

function eq(actual: unknown, expected: unknown, label: string): void {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) {
		passed++;
	} else {
		failed++;
		console.error(`  ✗ ${label}\n    期望 ${e}\n    实际 ${a}`);
	}
}

function section(name: string): void {
	console.log(`\n■ ${name}`);
}

function mustParse(filePath: string, lineIndex: number, line: string): TaskItem {
	const t = parseTaskLine(line, filePath, lineIndex, "Inbox");
	if (!t) throw new Error(`用例行解析失败: ${line}`);
	return t;
}

void (async () => {
	// ---------- 1. 任务行解析 ----------
	section("任务行解析");
	{
		const t = mustParse("a.md", 0, "- [ ] 买菜 📅 2026-11-12");
		eq(t.title, "买菜", "全天任务：标题");
		eq(t.dueDate, "2026-11-12", "全天任务：到期日来自 📅");
		eq(t.startTime, null, "全天任务：无时段");
		eq(t.done, false, "未完成");
	}
	{
		const t = mustParse("a.md", 0, "- [ ] 周会 📅 2026-11-12 ⏰ 2026-11-12 09:00 - 10:30");
		eq(t.startTime, "09:00", "时段任务：开始时间");
		eq(t.endTime, "10:30", "时段任务：结束时间");
		eq(t.dueDate, "2026-11-12", "时段任务：到期日");
	}
	{
		const t = mustParse("a.md", 0, "- [x] 老任务 ✅ 2026-11-01");
		eq(t.done, true, "已完成");
		eq(t.completionDate, "2026-11-01", "完成日期来自 ✅");
	}
	{
		const t = parseTaskLine("随便一行文本", "a.md", 0, "Inbox");
		ok(t === null, "非任务行返回 null");
	}
	{
		const line = "- [ ] 原样保留 📅 2026-11-12";
		const t = mustParse("a.md", 2, line);
		eq(t.rawLine, line, "rawLine 快照 = 原始行（写保护校验基准）");
	}

	// ---------- 2. 序列化 round-trip（改格式时这里会当场红） ----------
	section("序列化 round-trip");
	const roundTripCases = [
		"- [ ] 买菜 📅 2026-11-12",
		"- [ ] 周会 📅 2026-11-12 ⏰ 2026-11-12 09:00 - 10:30",
		"- [x] 老任务 📅 2026-11-01 ✅ 2026-11-02",
		"- [ ] 手写  多空格   📅 2026-11-12",
	];
	for (const line of roundTripCases) {
		const t1 = mustParse("r.md", 0, line);
		const t2 = mustParse("r.md", 0, serializeTask(t1));
		eq(
			[t2.title, t2.done, t2.dueDate, t2.startTime, t2.endTime, t2.completionDate],
			[t1.title, t1.done, t1.dueDate, t1.startTime, t1.endTime, t1.completionDate],
			`round-trip 字段一致: ${line}`
		);
	}

	// ---------- 3. 完成态切换（toggledLine，日历勾选走这里） ----------
	section("完成态切换");
	{
		const out = toggledLine("- [ ] 买菜 📅 2026-11-12", "2026-11-11");
		eq(out, "- [x] 买菜 📅 2026-11-12 ✅ 2026-11-11", "勾选：置 [x] 并追加当天 ✅");
	}
	{
		// 用户手动去掉 [x] 但行里残留 ✅ 的异常输入：勾选时不重复追加完成日期
		const out = toggledLine("- [ ] 老 📅 2026-11-01 ✅ 2026-11-01", "2026-11-11");
		eq(out, "- [x] 老 📅 2026-11-01 ✅ 2026-11-01", "已有 ✅ 不重复追加");
	}
	{
		const out = toggledLine("- [x] 老 📅 2026-11-01 ✅ 2026-11-01", "2026-11-11");
		eq(out.includes("[ ]") && !out.includes("✅"), true, "取消完成：去 ✅ 置回 [ ]");
	}
	{
		const out = toggledLine("\t- [ ] 缩进行 📅 2026-11-12", "2026-11-11");
		eq(out.startsWith("\t- [x]"), true, "缩进保留");
	}

	// ---------- 4. 行内编辑函数 ----------
	section("行内编辑");
	{
		const out = withDueDate("- [ ] 买菜 📅 2026-11-12", "2026-11-20");
		eq(out, "- [ ] 买菜 📅 2026-11-20", "改期：替换 📅");
	}
	{
		const out = withDueDate("- [ ] 没日期", "2026-11-20");
		eq(out, "- [ ] 没日期 📅 2026-11-20", "改期：原行无 📅 则追加");
	}
	{
		const out = withDueDate(
			"- [ ] 周会 📅 2026-11-12 ⏰ 2026-11-12 09:00 - 10:30",
			"2026-11-20"
		);
		eq(
			out,
			"- [ ] 周会 📅 2026-11-20 ⏰ 2026-11-20 09:00 - 10:30",
			"改期：⏰ 内嵌日期同步替换"
		);
	}
	{
		const t = mustParse("a.md", 0, "- [ ] 旧名 📅 2026-11-12");
		eq(
			withTitle(t, "新名"),
			"- [ ] 新名 📅 2026-11-12",
			"改标题：保留其余元数据"
		);
	}
	{
		const t = mustParse("a.md", 0, "- [ ] 周会 📅 2026-11-12");
		eq(
			withTimeRange(t, "09:00", "10:00"),
			"- [ ] 周会 📅 2026-11-12 ⏰ 2026-11-12 09:00 - 10:00",
			"设时段"
		);
		eq(
			withTimeRange(t, null, null),
			"- [ ] 周会 📅 2026-11-12",
			"转全天（去时段）"
		);
	}
	{
		eq(
			buildTaskLine("新建", "2026-11-12"),
			"- [ ] 新建 📅 2026-11-12",
			"快速新建：全天任务行"
		);
		eq(
			buildTaskLine("新建", "2026-11-12", "09:00", "10:00"),
			"- [ ] 新建 📅 2026-11-12 ⏰ 2026-11-12 09:00 - 10:00",
			"快速新建：带时段任务行"
		);
	}

	// ---------- 5. 行级写保护（便签数据安全命门） ----------
	section("行级写保护");
	const idx = new TaskIndexFs();

	// 文件未变 → 允许写入，且只改目标行
	files = new Map();
	writes.length = 0;
	files.set("note.md", "前言\n- [ ] 买菜 📅 2026-11-12\n后记\n");
	{
		const t = mustParse("note.md", 1, "- [ ] 买菜 📅 2026-11-12");
		const r = await idx.updateTask(t, toggledLine(t.rawLine, "2026-11-11"));
		ok(r === true, "文件未变 → 允许写入");
		eq(
			files.get("note.md"),
			"前言\n- [x] 买菜 📅 2026-11-12 ✅ 2026-11-11\n后记\n",
			"只改写目标行，其余行原样"
		);
	}

	// 行内容被外部改过（浮窗/Obsidian 正在编辑）→ 拒绝写入，绝不写盘
	files.set("note.md", "前言\n- [ ] 外部改过 📅 2026-11-12\n后记\n");
	writes.length = 0;
	{
		const t = mustParse("note.md", 1, "- [ ] 买菜 📅 2026-11-12");
		const r = await idx.updateTask(t, "- [x] 买菜 📅 2026-11-12 ✅ 2026-11-11");
		ok(r === false, "行内容被外部改动 → 拒绝写入");
		ok(writes.length === 0, "拒绝时绝不写盘");
	}

	// 行被删除（行号错位）→ 拒绝写入
	files.set("note.md", "前言\n后记\n");
	{
		const t = mustParse("note.md", 1, "- [ ] 买菜 📅 2026-11-12");
		const r = await idx.updateTask(t, "- [x] 买菜 📅 2026-11-12 ✅ 2026-11-11");
		ok(r === false, "行被删除（行号越界）→ 拒绝写入");
	}

	// CRLF 文件：rawLine 无 \r，比对与写回都不破坏原换行
	files.set("crlf.md", "前言\r\n- [ ] 买菜 📅 2026-11-12\r\n后记\r\n");
	{
		const t = mustParse("crlf.md", 1, "- [ ] 买菜 📅 2026-11-12");
		const r = await idx.updateTask(t, toggledLine(t.rawLine, "2026-11-11"));
		ok(r === true, "CRLF 文件 → 允许写入");
		const after = files.get("crlf.md") ?? "";
		ok(
			!after.replace(/\r\n/g, "").includes("\n"),
			"写回保持 CRLF，不混入裸 \n"
		);
		eq(
			after,
			"前言\r\n- [x] 买菜 📅 2026-11-12 ✅ 2026-11-11\r\n后记\r\n",
			"CRLF 文件改写结果逐字节正确"
		);
	}

	// 同文件多任务行：只改目标行
	files.set("multi.md", "- [ ] A 📅 2026-11-12\n- [ ] B 📅 2026-11-13\n");
	{
		const t = mustParse("multi.md", 1, "- [ ] B 📅 2026-11-13");
		const r = await idx.updateTask(t, toggledLine(t.rawLine, "2026-11-11"));
		ok(r === true, "多任务文件 → 允许写入");
		eq(
			files.get("multi.md"),
			"- [ ] A 📅 2026-11-12\n- [x] B 📅 2026-11-13 ✅ 2026-11-11\n",
			"只改目标行，兄弟行原样"
		);
	}

	// 多任务文件场景上面的用例已覆盖；下面守护卡片任务正文（日历弹层"编辑内容"）

	// ---------- 6. 卡片任务正文（任务行之外的描述文字） ----------
	section("卡片任务正文");

	// 卡片任务：读正文 = 任务行之外的全部文本
	files.set("卡片任务.md", "- [ ] 卡片任务 📅 2026-11-12\n第一段\n- 子项\n");
	{
		const t = mustParse("卡片任务.md", 0, "- [ ] 卡片任务 📅 2026-11-12");
		ok(idx.isCardTask(t) === true, "文件名 = 任务名 → 识别为卡片任务");
		const body = await idx.readCardBody(t);
		eq(body, "第一段\n- 子项", "读正文：剔除任务行与尾随换行");
	}

	// 非卡片任务（内嵌在笔记里）→ 正文读写均拒绝
	files.set("note.md", "前言\n- [ ] 买菜 📅 2026-11-12\n后记\n");
	{
		const t = mustParse("note.md", 1, "- [ ] 买菜 📅 2026-11-12");
		ok(idx.isCardTask(t) === false, "文件名 ≠ 任务名 → 非卡片任务");
		eq(await idx.readCardBody(t), null, "非卡片任务 → 读正文返回 null");
		writes.length = 0;
		const r = await idx.updateCard(t, "- [ ] 买菜 📅 2026-11-13", "正文");
		ok(r === false, "非卡片任务 → updateCard 拒绝");
		ok(writes.length === 0, "非卡片任务 → 拒绝时绝不写盘");
	}

	// 卡片任务写回：任务行替换 + 正文重写，规范布局 = 任务行 + 正文
	files.set("旧名.md", "- [ ] 旧名 📅 2026-11-12\n旧正文\n");
	{
		const t = mustParse("旧名.md", 0, "- [ ] 旧名 📅 2026-11-12");
		const r = await idx.updateCard(t, "- [ ] 新名 📅 2026-11-13", "新正文\n第二行");
		ok(r === true, "卡片任务 → 允许写入");
		eq(
			files.get("旧名.md"),
			"- [ ] 新名 📅 2026-11-13\n新正文\n第二行\n",
			"写回：任务行替换 + 正文重写 + 规范布局"
		);
	}

	// 正文清空 → 文件只留任务行
	files.set("旧名.md", "- [ ] 旧名 📅 2026-11-12\n旧正文\n");
	{
		const t = mustParse("旧名.md", 0, "- [ ] 旧名 📅 2026-11-12");
		const r = await idx.updateCard(t, "- [ ] 旧名 📅 2026-11-12", "");
		ok(r === true, "正文清空 → 允许写入");
		eq(files.get("旧名.md"), "- [ ] 旧名 📅 2026-11-12\n", "正文清空 → 只留任务行");
	}

	// 行级写保护对 updateCard 同样生效：任务行被外部改动 → 拒绝且不写盘
	files.set("旧名.md", "- [ ] 外部改过 📅 2026-11-12\n旧正文\n");
	{
		const t = mustParse("旧名.md", 0, "- [ ] 旧名 📅 2026-11-12");
		writes.length = 0;
		const r = await idx.updateCard(t, "- [ ] 新名 📅 2026-11-13", "新正文");
		ok(r === false, "任务行被外部改动 → updateCard 拒绝");
		ok(writes.length === 0, "拒绝时绝不写盘");
	}

	// CRLF 卡片：写回保持 CRLF
	files.set("旧名.md", "- [ ] 旧名 📅 2026-11-12\r\n旧正文\r\n");
	{
		const t = mustParse("旧名.md", 0, "- [ ] 旧名 📅 2026-11-12");
		const r = await idx.updateCard(t, "- [ ] 新名 📅 2026-11-13", "新正文");
		ok(r === true, "CRLF 卡片 → 允许写入");
		const after = files.get("旧名.md") ?? "";
		ok(
			!after.replace(/\r\n/g, "").includes("\n"),
			"卡片写回保持 CRLF，不混入裸 \n"
		);
		eq(
			after,
			"- [ ] 新名 📅 2026-11-13\r\n新正文\r\n",
			"CRLF 卡片改写结果逐字节正确"
		);
	}

	// ---------- 7. frontmatter 卡片 + 便签正文（v0.3.4） ----------
	section("frontmatter 卡片与便签正文");

	// 带 frontmatter 的卡片任务：读正文剔除 frontmatter，写回保留 frontmatter
	files.set(
		"旧名.md",
		"---\ncreated: 2026-12-21\nopacity: 80\n---\n- [ ] 旧名 📅 2026-11-12\n旧正文\n"
	);
	{
		const t = mustParse("旧名.md", 4, "- [ ] 旧名 📅 2026-11-12");
		ok(idx.isCardTask(t) === true, "带 frontmatter 的卡片任务仍识别为卡片");
		eq(await idx.readCardBody(t), "旧正文", "读正文剔除 frontmatter 与任务行");
		const r = await idx.updateCard(t, "- [ ] 新名 📅 2026-11-13", "新正文");
		ok(r === true, "带 frontmatter 卡片 → 允许写入");
		eq(
			files.get("旧名.md"),
			"---\ncreated: 2026-12-21\nopacity: 80\n---\n- [ ] 新名 📅 2026-11-13\n新正文\n",
			"写回保留 frontmatter，布局 = frontmatter + 任务行 + 正文"
		);
	}

	// 标题含非法字符被净化（`:` → `-`）的旧文件：净化后同名 → 识别为卡片
	files.set(
		"笔记测试2026年12月21日14-2708.md",
		"- [ ] 笔记测试2026年12月21日14:2708 📅 2026-12-21\n"
	);
	{
		const t = mustParse(
			"笔记测试2026年12月21日14-2708.md",
			0,
			"- [ ] 笔记测试2026年12月21日14:2708 📅 2026-12-21"
		);
		ok(idx.isCardTask(t) === true, "标题含 `:` 净化成 `-` 的旧文件 → 识别为卡片任务");
	}

	// 便签任务：读/写 frontmatter 之后的正文
	files.set(
		"便签A.md",
		"---\ncreated: 2026-12-21\ndue: 2026-12-21\nstatus: 未开始\n---\n旧正文\n第二行\n"
	);
	{
		const memo = parseMemoTask("便签A.md", files.get("便签A.md")!);
		ok(memo !== null && memo.kind === "memo", "frontmatter 带 due → 便签任务");
		eq(await idx.readMemoBody(memo!), "旧正文\n第二行", "读便签正文（frontmatter 之后）");
		const r = await idx.updateMemoTask(memo!, { body: "新正文" });
		ok(r === true, "便签任务 → 允许写正文");
		eq(
			files.get("便签A.md"),
			"---\ncreated: 2026-12-21\ndue: 2026-12-21\nstatus: 未开始\n---\n新正文",
			"写回：保留属性、替换正文"
		);
	}

	// ---------- 汇总 ----------
	console.log(`\n${passed} 通过, ${failed} 失败`);
	process.exit(failed > 0 ? 1 : 0);
})();
