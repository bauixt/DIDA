/**
 * 便签浮窗编辑器内核：CodeMirror 6（Obsidian 同款编辑器组件）。
 *
 * 架构：文档 = 纯 Markdown 文本，与磁盘文件一一对应（文件即真相）。
 * 所有渲染——# 标题 / - 列表 / 1. 有序列表 / --- 分割线 / **粗** / ~~删~~ /
 * ==高亮== / 颜色 span / ![[图片]] 内联图——都通过 decoration 实现：
 * 装饰只负责"显示"（隐藏标记、加行样式、插挂件），绝不修改文档文本；
 * 光标 / 输入法 / 撤销 / 选区全部由 CM6 处理，从根上避开 contenteditable 的坑。
 *
 * 平台无关：宿主通过 FloatEditorHost 提供图片读写等能力，
 * Tauri / Electron 各自实现宿主后共用本模块。
 */

import { EditorState, RangeSetBuilder, StateEffect, Transaction } from "@codemirror/state";
import {
	Decoration,
	DecorationSet,
	EditorView,
	ViewPlugin,
	ViewUpdate,
	WidgetType,
	keymap,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";

// ---------- 宿主接口 ----------

export interface FloatEditorHost {
	/** 按附件名读图片 dataURL（未找到返回 null） */
	readImage(name: string): Promise<string | null>;
	/** 保存粘贴的图片，返回可插入的附件名（失败返回 null，已自行报错） */
	savePastedImage(data: Uint8Array, ext: string): Promise<string | null>;
	/** 点击图片放大查看 */
	onImageClick(url: string): void;
	/** 文档变化（宿主做防抖保存） */
	onDocChange(): void;
	/** 选区变化（宿主控制样式条显隐） */
	onSelectionChange(hasSelection: boolean): void;
}

export interface FloatEditor {
	view: EditorView;
	/** 全文 Markdown 文本（= 磁盘文件正文） */
	getText(): string;
	/** 外部修改时整体替换（不进撤销历史） */
	setText(text: string): void;
	hasSelection(): boolean;
	/** 样式条命令：bold / strike / mark / color / clear */
	bubbleCommand(cmd: string, color?: string): void;
	focus(): void;
	isFocused(): boolean;
}

// ---------- 行内语法正则（单行进，不跨行） ----------

const INLINE_RE =
	/(!\[\[[^\]]+\]\])|(\*\*(.+?)\*\*)|(~~(.+?)~~)|(==(.+?)==)|(<span style="color:([^"]+)">([\s\S]*?)<\/span>)/g;

// ---------- 工厂 ----------

export function createFloatEditor(mount: HTMLElement, initial: string, host: FloatEditorHost): FloatEditor {
	// 图片加载状态机：loading / ok(dataURL) / miss
	type ImgStatus = { kind: "loading" } | { kind: "ok"; url: string } | { kind: "miss" };
	const imgMap = new Map<string, ImgStatus>();
	const refreshImg = StateEffect.define<null>();

	function ensureImage(name: string, view: EditorView): void {
		if (imgMap.has(name)) return;
		imgMap.set(name, { kind: "loading" });
		host.readImage(name)
			.then((url) => {
				imgMap.set(name, url ? { kind: "ok", url } : { kind: "miss" });
				view.dispatch({ effects: refreshImg.of(null) });
			})
			.catch(() => {
				imgMap.set(name, { kind: "miss" });
				view.dispatch({ effects: refreshImg.of(null) });
			});
	}

	// ---------- 挂件 ----------

	class ImgWidget extends WidgetType {
		constructor(
			readonly name: string,
			readonly status: ImgStatus
		) {
			super();
		}
		eq(other: ImgWidget): boolean {
			if (other.name !== this.name || other.status.kind !== this.status.kind) return false;
			if (this.status.kind === "ok" && other.status.kind === "ok") return other.status.url === this.status.url;
			return true;
		}
		toDOM(view: EditorView): HTMLElement {
			const wrap = document.createElement("span");
			wrap.className = "md-imgwrap";
			if (this.status.kind === "ok") {
				const url = this.status.url;
				const img = document.createElement("img");
				img.className = "inimg";
				img.src = url;
				img.addEventListener("click", () => host.onImageClick(url));
				wrap.appendChild(img);
			} else {
				const miss = document.createElement("span");
				miss.className = "imgmiss";
				miss.textContent = this.status.kind === "miss" ? "[未找到图片: " + this.name + "]" : "[图片: " + this.name + "]";
				wrap.appendChild(miss);
				ensureImage(this.name, view); // loading 态触发加载；已终态则是重算残留，幂等
			}
			return wrap;
		}
	}

	// ---------- decoration 构建 ----------

	function addInlineDecos(view: EditorView, builder: RangeSetBuilder<Decoration>, from: number, to: number): void {
		const slice = view.state.doc.sliceString(from, to);
		INLINE_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = INLINE_RE.exec(slice))) {
			const abs = from + m.index;
			if (m[0] === "") {
				INLINE_RE.lastIndex++;
				continue;
			}
			if (m[1] !== undefined) {
				// ![[name]] → 内联图片挂件
				const name = m[1].slice(3, -2).trim();
				ensureImage(name, view);
				const status: ImgStatus = imgMap.get(name) ?? { kind: "loading" };
				builder.add(abs, abs + m[1].length, Decoration.replace({ widget: new ImgWidget(name, status) }));
			} else if (m[2] !== undefined) {
				const innerFrom = abs + 2;
				const innerTo = abs + m[2].length - 2;
				builder.add(abs, innerFrom, Decoration.replace({}));
				builder.add(innerFrom, innerTo, Decoration.mark({ class: "md-b" }));
				builder.add(innerTo, innerTo + 2, Decoration.replace({}));
			} else if (m[4] !== undefined) {
				const innerFrom = abs + 2;
				const innerTo = abs + m[4].length - 2;
				builder.add(abs, innerFrom, Decoration.replace({}));
				builder.add(innerFrom, innerTo, Decoration.mark({ class: "md-s" }));
				builder.add(innerTo, innerTo + 2, Decoration.replace({}));
			} else if (m[6] !== undefined) {
				const innerFrom = abs + 2;
				const innerTo = abs + m[6].length - 2;
				builder.add(abs, innerFrom, Decoration.replace({}));
				builder.add(innerFrom, innerTo, Decoration.mark({ class: "md-k" }));
				builder.add(innerTo, innerTo + 2, Decoration.replace({}));
			} else if (m[8] !== undefined) {
				const openLen = ('<span style="color:' + m[9] + '">').length;
				const innerFrom = abs + openLen;
				const innerTo = abs + m[8].length - "</span>".length;
				builder.add(abs, innerFrom, Decoration.replace({}));
				builder.add(innerFrom, innerTo, Decoration.mark({ attributes: { style: "color:" + m[9] } }));
				builder.add(innerTo, abs + m[8].length, Decoration.replace({}));
			}
		}
	}

	function buildDecorations(view: EditorView): DecorationSet {
		const builder = new RangeSetBuilder<Decoration>();
		const doc = view.state.doc;
		for (let i = 1; i <= doc.lines; i++) {
			const line = doc.line(i);
			const text = line.text;
			if (text === "---") {
				// 光标在分割线行时显示 --- 原文便于编辑；离开后渲染成横线。
				// 关键：用 line decoration 的 ::before 画横线，而不是 block widget。
				// block widget（display:block 的挂件）会把分割线行撑成「横线 + 一个幻影空行」，
				// 导致分割线下面第一行无法输入、文字落到再下一行。
				const onHr = view.state.doc.lineAt(view.state.selection.main.head).number === i;
				if (!onHr) {
					// 注意顺序：line decoration 必须先于同位置的 replace/point decoration 加入，
					// 否则 RangeSetBuilder 报 "Ranges must be added sorted by 'from' position and 'startSide'"。
					builder.add(line.from, line.from, Decoration.line({ class: "md-hr-line" }));
					builder.add(line.from, line.to, Decoration.replace({}));
				}
				continue;
			}
			let contentFrom = line.from;
			let m: RegExpMatchArray | null;
			const hm = /^(#{1,3}) /.exec(text);
			const lim = /^- /.test(text);
			const om = /^(\d{1,9})\. /.exec(text);
			const lineClass = hm ? "md-h" + hm[1].length : lim ? "md-li" : om ? "md-oli" : "";
			if (lineClass) builder.add(line.from, line.from, Decoration.line({ class: lineClass }));
		if (hm) {
			// 光标在标题行时保留 # 标记显示，方便编辑层级；否则隐藏标记
			const onHeading = view.state.doc.lineAt(view.state.selection.main.head).number === i;
			if (!onHeading) {
				builder.add(line.from, line.from + hm[1].length + 1, Decoration.replace({}));
			}
			contentFrom = line.from + hm[1].length + 1;
		} else if (lim) {
				builder.add(line.from, line.from + 2, Decoration.replace({}));
				contentFrom = line.from + 2;
			} else if (om) {
				builder.add(line.from, line.from + om[0].length, Decoration.replace({}));
				contentFrom = line.from + om[0].length;
			}
			addInlineDecos(view, builder, contentFrom, line.to);
		}
		return builder.finish();
	}

	const mdPlugin = ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			constructor(readonly view: EditorView) {
				this.decorations = buildDecorations(view);
			}
			update(u: ViewUpdate): void {
				if (
					u.docChanged ||
					u.viewportChanged ||
					u.selectionSet ||
					u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshImg)))
				) {
					this.decorations = buildDecorations(u.view);
				}
			}
		},
		{ decorations: (v) => v.decorations }
	);

	// ---------- 列表回车 / 退格 ----------

	function listEnter(view: EditorView): boolean {
		const sel = view.state.selection.main;
		if (!sel.empty) return false;
		const line = view.state.doc.lineAt(sel.head);
		const before = view.state.doc.sliceString(line.from, sel.head);
		const after = view.state.doc.sliceString(sel.head, line.to);
		if (after !== "") return false; // 行中回车走默认拆分
		const li = /^- (.*)$/.exec(before);
		const oli = /^(\d{1,9})\. (.*)$/.exec(before);
		if (!li && !oli) return false;
		if (before === (li ? "- " : oli![1] + ". ")) {
			// 空列表项回车 = 退出列表：整行清空
			view.dispatch({
				changes: { from: line.from, to: line.to, insert: "" },
				selection: { anchor: line.from },
				scrollIntoView: true,
			});
		} else {
			const next = li ? "- " : String(parseInt(oli![1], 10) + 1) + ". ";
			view.dispatch({
				changes: { from: sel.head, insert: "\n" + next },
				selection: { anchor: sel.head + 1 + next.length },
				scrollIntoView: true,
			});
		}
		return true;
	}

	// 行内闭合标记回车：光标后紧跟 </span> / ** / ~~ / == 时，把换行挪到闭合标记之后。
	// 否则回车会把 </span> 挤到下一行，span 跨行后单行渲染失效、露出原始标记文本。
	function inlineEnter(view: EditorView): boolean {
		const sel = view.state.selection.main;
		if (!sel.empty) return false;
		const pos = sel.head;
		const line = view.state.doc.lineAt(pos);
		const after = view.state.doc.sliceString(pos, line.to);
		const m = /^(<\/span>|\*\*|~~|==)/.exec(after);
		if (!m) return false;
		const insertAt = pos + m[1].length;
		view.dispatch({
			changes: { from: insertAt, to: insertAt, insert: "\n" },
			selection: { anchor: insertAt + 1 },
			scrollIntoView: true,
		});
		return true;
	}

	function listBackspace(view: EditorView): boolean {
		const sel = view.state.selection.main;
		if (!sel.empty) return false;
		const line = view.state.doc.lineAt(sel.head);
		const before = view.state.doc.sliceString(line.from, sel.head);
		let markerLen = 0;
		if (/^- $/.test(before)) markerLen = 2;
		else if (/^\d{1,9}\. $/.test(before)) markerLen = before.length;
		if (!markerLen) return false;
		view.dispatch({
			changes: { from: line.from, to: line.from + markerLen, insert: "" },
			selection: { anchor: line.from },
		});
		return true;
	}

	// ---------- 选区包标记 / 去标记 ----------

	function stripInlineMarks(text: string): string {
		return text
			.replace(/\*\*/g, "")
			.replace(/~~/g, "")
			.replace(/==/g, "")
			.replace(/<span style="color:[^"]*">/g, "")
			.replace(/<\/span>/g, "");
	}

	// ---------- 粘贴图片 ----------

	function handlePaste(event: ClipboardEvent, view: EditorView): boolean {
		const cd = event.clipboardData;
		if (!cd) return false;
		let imgItem: DataTransferItem | null = null;
		for (let i = 0; i < cd.items.length; i++) {
			if (cd.items[i].type && cd.items[i].type.indexOf("image/") === 0) {
				imgItem = cd.items[i];
				break;
			}
		}
		if (!imgItem) return false; // 纯文本粘贴交给 CM6 默认（文档即纯文本，天然安全）
		event.preventDefault();
		const file = imgItem.getAsFile();
		if (!file) return false;
		const ext = (imgItem.type.split("/")[1] || "png").replace("jpeg", "jpg");
		void file.arrayBuffer().then(async (ab) => {
			const name = await host.savePastedImage(new Uint8Array(ab), ext);
			if (!name) return;
			const sel = view.state.selection.main;
			const insert = "![[" + name + "]]";
			view.dispatch({
				changes: { from: sel.from, to: sel.to, insert },
				selection: { anchor: sel.from + insert.length },
				scrollIntoView: true,
			});
		});
		return true;
	}

	// 分割线自动换行：光标在 --- 行尾输入非 '-' 字符时，先换行再插入，
	// 避免文字拼在 --- 后面变成 "---xxx"（用户想在横线下面打字）。
	const hrAutoNewline = EditorView.inputHandler.of((view, from, to, text) => {
		if (text === "-") return false;
		const line = view.state.doc.lineAt(from);
		if (line.text === "---" && from === line.to && to === line.to) {
			view.dispatch({
				changes: { from: line.to, to: line.to, insert: "\n" + text },
				selection: { anchor: line.to + 1 + text.length },
				scrollIntoView: true,
			});
			return true;
		}
		return false;
	});

	// ---------- 组装 ----------

	const view = new EditorView({
		parent: mount,
		state: EditorState.create({
			doc: initial,
			extensions: [
				history(),
				keymap.of([
				{ key: "Enter", run: listEnter },
				{ key: "Enter", run: inlineEnter },
				{ key: "Backspace", run: listBackspace },
			]),
				keymap.of([...defaultKeymap, ...historyKeymap]),
				EditorView.lineWrapping,
				mdPlugin,
				hrAutoNewline,
				EditorView.updateListener.of((u) => {
					if (u.docChanged) host.onDocChange();
					if (u.startState.selection !== u.state.selection || u.docChanged) {
						host.onSelectionChange(!u.state.selection.main.empty);
					}
				}),
				EditorView.domEventHandlers({ paste: handlePaste }),
			],
		}),
	});

	return {
		view,
		getText: () => view.state.doc.toString(),
		setText: (text: string) => {
			const cur = view.state.doc.toString();
			if (cur === text) return;
			view.dispatch({
				changes: { from: 0, to: cur.length, insert: text },
				annotations: [Transaction.addToHistory.of(false)],
			});
		},
		hasSelection: () => !view.state.selection.main.empty,
		bubbleCommand: (cmd: string, color?: string) => {
			const sel = view.state.selection.main;
			if (sel.empty) return;
			const text = view.state.doc.sliceString(sel.from, sel.to);
			let replacement = text;
			if (cmd === "bold") replacement = "**" + text + "**";
			else if (cmd === "strike") replacement = "~~" + text + "~~";
			else if (cmd === "mark") replacement = "==" + text + "==";
			else if (cmd === "color" && color) replacement = '<span style="color:' + color + '">' + text + "</span>";
			else if (cmd === "clear") replacement = stripInlineMarks(text);
			else return;
			view.dispatch({
				changes: { from: sel.from, to: sel.to, insert: replacement },
				selection: { anchor: sel.from, head: sel.from + replacement.length },
			});
		},
		focus: () => view.focus(),
		isFocused: () => view.hasFocus,
	};
}
