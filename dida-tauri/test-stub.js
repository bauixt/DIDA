// 测试桩：冒充 window.__TAURI_INTERNALS__，让 float.js 在浏览器里跑起来
(function () {
	var MEMO = {
		rel: "notes/test.md",
		title: "测试便签",
		color: "#1c2733",
		opacity: 90,
		body: "# 大标题\n## 二级标题\n### 三级标题\n- 苹果\n- 香蕉\n1. 第一项\n2. 第二项\n---\n普通**加粗**==高亮==~~删除~~文字\n",
	};
	var FM = '---\ncolor: "#1c2733"\nopacity: 90\n---\n';
	window.__lastInvoke = [];
	window.__externalRaw = undefined; // 外部修改测试用：设置后下一次轮询生效
	window.__lastSavedBody = MEMO.body;
	window.__TAURI_INTERNALS__ = {
		metadata: { currentWindow: { label: "float-test" } },
		transformCallback: function () { return Math.floor(Math.random() * 1e9); },
		unregisterCallback: function () {},
		invoke: async function (cmd, args) {
			args = args || {};
			window.__lastInvoke.push({ cmd: cmd, body: args.body });
			switch (cmd) {
				case "float_init":
					return MEMO;
				case "float_save_body":
					window.__lastSavedBody = args.body;
					return FM + args.body;
				case "float_read_raw":
					return FM + (window.__externalRaw !== undefined ? window.__externalRaw : window.__lastSavedBody);
				case "float_find_image":
					return null;
				case "float_save_attachment":
					return "C:/fake/" + args.name;
				case "float_read_dataurl":
					return "data:image/png;base64,xxx";
				case "float_save_look":
					return FM + window.__lastSavedBody;
				case "float_rename":
					return args.newTitle + ".md";
			}
			throw new Error("unknown cmd " + cmd);
		},
	};
})();
