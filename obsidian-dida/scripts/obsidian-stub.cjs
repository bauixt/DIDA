// obsidian API 的最小桩，仅用于 Node 环境下编译测试
class Notice {
	constructor(msg) { console.log("[Notice]", msg); }
}
class TFile {}
class App {}
module.exports = { Notice, TFile, App };
