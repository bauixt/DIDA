// weekLayout 白盒单测：周日期推算、时间换算、重叠分栏、拖放时间计算
// 前置：.tmp-*.cjs 是 esbuild 编译产物，已 gitignore；首次运行前执行：
//   npx esbuild src/weekLayout.ts --bundle --format=cjs --platform=node --outfile=scripts/.tmp-week.cjs
const {
	HOUR_H,
	toMin,
	toHHMM,
	durationMin,
	weekDates,
	layoutTimedTasks,
	droppedTimeRange,
} = require("./.tmp-week.cjs");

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

function t(startTime, endTime) {
	return {
		id: Math.random().toString(36).slice(2),
		filePath: "Tasks.md",
		lineIndex: 0,
		title: "任务",
		done: false,
		dueDate: "2026-09-21",
		startTime,
		endTime,
		completionDate: null,
		listName: "Inbox",
	};
}

console.log("\n[1] 时间换算");
eq(toMin("09:30"), 570, "toMin 09:30");
eq(toMin("00:00"), 0, "toMin 00:00");
eq(toHHMM(570), "09:30", "toHHMM 570");
eq(toHHMM(24 * 60 + 30), "23:59", "toHHMM 钳制上限");
eq(toHHMM(-5), "00:00", "toHHMM 钳制下限");

console.log("\n[2] 时长");
eq(durationMin(t("14:00", "15:30")), 90, "正常时段 90 分钟");
eq(durationMin(t("14:00", null)), 60, "无结束时间默认 60");
eq(durationMin(t(null, null)), 60, "全天任务默认 60");
eq(durationMin(t("23:00", "01:00")), 60, "跨午夜异常按默认 60");

console.log("\n[3] 周日期推算（2026-09-21 是周一）");
eq(
	weekDates(new Date(2026, 8, 21), 1),
	["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25", "2026-09-26", "2026-09-27"],
	"周一起始：周一当天"
);
eq(
	weekDates(new Date(2026, 8, 27), 1)[0],
	"2026-09-21",
	"周一起始：周日仍属本周"
);
eq(
	weekDates(new Date(2026, 8, 21), 0)[0],
	"2026-09-20",
	"周日起始：周一属于前一天开始的周"
);
eq(
	weekDates(new Date(2026, 0, 1), 1),
	["2025-12-29", "2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"],
	"跨年周"
);

console.log("\n[4] 重叠分栏");
const noOverlap = layoutTimedTasks([t("09:00", "10:00"), t("10:00", "11:00")]);
eq(noOverlap.length, 2, "不重叠：两个块");
eq(noOverlap[0].lanes, 1, "不重叠：一栏");
eq(noOverlap[0].top, (9 * 60 * HOUR_H) / 60, "不重叠：top 换算");
eq(noOverlap[0].height, HOUR_H, "不重叠：1 小时高度");

const overlap = layoutTimedTasks([t("09:00", "10:00"), t("09:30", "10:30"), t("14:00", "15:00")]);
eq(overlap[0].lanes, 2, "重叠：两栏");
eq(overlap[0].lane !== overlap[1].lane, true, "重叠：分在不同栏");
eq(overlap[2].lanes, 2, "重叠：总栏数一致");
eq(overlap[2].lane === overlap[0].lane || overlap[2].lane === overlap[1].lane, true, "重叠：第三个任务复用已有栏");

const short = layoutTimedTasks([t("09:00", "09:05")]);
eq(short[0].height, 18, "极短任务最小高度 18px");

console.log("\n[5] 拖放落点时间");
eq(droppedTimeRange(t("14:00", "15:30"), 9), { startTime: "09:00", endTime: "10:30" }, "保持 90 分钟时长");
eq(droppedTimeRange(t(null, null), 9), { startTime: "09:00", endTime: "10:00" }, "全天任务拖入给 1 小时");
eq(droppedTimeRange(t("22:00", "23:00"), 23), { startTime: "23:00", endTime: "23:59" }, "午夜前钳制");

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
