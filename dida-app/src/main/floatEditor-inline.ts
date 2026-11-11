/**
 * CM6 编辑器内核的 IIFE 打包入口：
 * 浮窗页面是 data:URL，无法加载外部脚本，构建时打成单文件由 floatWindow 内联。
 * 内核本体与 Tauri 版共用（dida-tauri/src/renderer/floatEditor.ts）。
 */
import { createFloatEditor } from "../../../dida-tauri/src/renderer/floatEditor";

(window as unknown as { createFloatEditor: typeof createFloatEditor }).createFloatEditor =
	createFloatEditor;
