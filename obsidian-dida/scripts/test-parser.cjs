// taskParser 白盒单测：直接对编译后的解析层做断言
// 前置：.tmp-*.cjs 是 esbuild 编译产物，已 gitignore；首次运行前执行：
//   npx esbuild src/taskParser.ts --bundle --format=cjs --platform=node --outfile=scripts/.tmp-parser.cjs
const {
	parseTaskLine,
	serializeTask,
	toggledLine,
	withDueDate,
	withTitle,
	buildTaskLine,
} = require("./.tmp-parser.cjs");

let pass = 0,
	fail = 0;
function eq(actual, expected, name) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) {
		pass++;
		console.log(`  ✓ ${name}`);
	} else {
		fail++;
		console.log(`  ✗ ${name}\n    期望: ${e}\n    实际: ${a}`);
	}
}

const LIST = "Work";

// ---------- 1. 全字段解析 ----------
console.log("\n[1] 全字段行解析");
const full = parseTaskLine(
	"- [ ] 写周报 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00",
	"Work/任务.md",
	3,
	LIST
);
eq(full.title, "写周报", "标题提取");
eq(full.dueDate, "2026-09-21", "到期日");
eq(full.startTime, "14:00", "开始时间");
eq(full.endTime, "15:00", "结束时间");
eq(full.done, false, "未完成态");
eq(full.listName, "Work", "清单名");
eq(full.id, "Work/任务.md:3", "id 生成");

// ---------- 2. 完成态解析 ----------
console.log("\n[2] 已完成行解析");
const done = parseTaskLine(
	"- [x] 已完成任务 📅 2026-09-20 ✅ 2026-09-21",
	"a.md",
	0,
	LIST
);
eq(done.done, true, "完成态");
eq(done.completionDate, "2026-09-21", "完成日期");
eq(done.title, "已完成任务", "完成行标题无 ✅ 残留");

// ---------- 3. 非任务行 ----------
console.log("\n[3] 非任务行");
eq(parseTaskLine("普通文本一行", "a.md", 0, LIST), null, "普通文本返回 null");
eq(parseTaskLine("- [x]没有空格", "a.md", 0, LIST), null, "无空格格式返回 null");

// ---------- 4. 序列化往返 ----------
console.log("\n[4] 序列化往返");
const roundTrip = serializeTask(full);
eq(
	roundTrip,
	"- [ ] 写周报 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00",
	"全字段序列化"
);
eq(serializeTask(done), "- [x] 已完成任务 📅 2026-09-20 ✅ 2026-09-21", "完成行序列化");

// ---------- 5. 勾选/取消完成 ----------
console.log("\n[5] 勾选/取消完成");
const uncheckedLine = "- [ ] 买东西 📅 2026-09-21";
const checkedLine = toggledLine(uncheckedLine, "2026-09-21");
eq(checkedLine, "- [x] 买东西 📅 2026-09-21 ✅ 2026-09-21", "勾选置 [x] 并追加 ✅ 当天");
const uncheckedAgain = toggledLine(checkedLine, "2026-09-21");
eq(uncheckedAgain, "- [ ] 买东西 📅 2026-09-21", "取消完成置回 [ ] 并移除 ✅");
// 重复勾选不叠加 ✅
const rechecked = toggledLine(uncheckedAgain, "2026-09-22");
eq(rechecked, "- [x] 买东西 📅 2026-09-21 ✅ 2026-09-22", "重复勾选不叠加 ✅");
// 带时段的勾选
const timedChecked = toggledLine(
	"- [ ] 会议 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00",
	"2026-09-21"
);
eq(
	timedChecked,
	"- [x] 会议 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00 ✅ 2026-09-21",
	"带时段勾选不丢字段"
);

// ---------- 6. 改期 ----------
console.log("\n[6] 改期（withDueDate）");
eq(
	withDueDate("- [ ] 会议 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00", "2026-09-25"),
	"- [ ] 会议 📅 2026-09-25 ⏰ 2026-09-25 14:00 - 15:00",
	"改期同步更新 ⏰ 内嵌日期（拖拽改期场景）"
);
eq(
	withDueDate("- [ ] 无日期任务", "2026-09-25"),
	"- [ ] 无日期任务 📅 2026-09-25",
	"无日期行追加 📅"
);

// ---------- 7. 改标题 ----------
console.log("\n[7] 改标题");
eq(
	withTitle(full, "写月报"),
	"- [ ] 写月报 📅 2026-09-21 ⏰ 2026-09-21 14:00 - 15:00",
	"改标题保留全部元数据"
);

// ---------- 8. 新建任务行 ----------
console.log("\n[8] 快速新建");
eq(buildTaskLine("新任务", "2026-09-21"), "- [ ] 新任务 📅 2026-09-21", "新建行格式");

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
