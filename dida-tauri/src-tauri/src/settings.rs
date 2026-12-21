//! 设置存储：JSON 文件（app 配置目录/dida-settings.json），结构与 Electron 版一致。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct LookHint {
	pub color: Option<String>,
	pub opacity: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
	/// 数据根目录（首次启动选择）
	pub data_root: String,
	/// 历史打开过的数据根目录（最近在前，供快捷切换；删除仅移出列表，不动文件夹）
	pub data_root_history: Vec<String>,
	/// 全局快捷键：便签浮窗显隐
	pub global_toggle_hotkey: String,
	/// 全局快捷键：快捷新建便签
	pub global_new_memo_hotkey: String,
	/// 主窗口外观主题："dark" | "light" | "system"（跟随系统）
	pub theme: String,
	/// 浮窗位置记忆：相对路径 → bounds
	pub float_bounds: HashMap<String, Bounds>,
	/// 最近一次浮窗便签
	pub last_float_memo: String,
	/// 最近一次使用的外观（新便签沿用）
	pub last_look: LookHint,
	/// 最近一次关闭的浮窗位置：全新便签的默认落点（其次才是屏幕靠右居中）
	pub last_closed_bounds: Option<Bounds>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
	pub x: Option<f64>,
	pub y: Option<f64>,
	pub width: f64,
	pub height: f64,
}

impl Default for Settings {
	fn default() -> Self {
		Self {
			data_root: String::new(),
			data_root_history: Vec::new(),
			global_toggle_hotkey: "Alt+Shift+Q".into(),
			global_new_memo_hotkey: "Alt+Shift+N".into(),
			theme: "system".into(),
			float_bounds: HashMap::new(),
			last_float_memo: String::new(),
			last_look: LookHint::default(),
			last_closed_bounds: None,
		}
	}
}

impl Settings {
	pub fn load(config_dir: &PathBuf) -> Self {
		let path = config_dir.join("dida-settings.json");
		fs::read_to_string(path)
			.ok()
			.and_then(|s| serde_json::from_str(&s).ok())
			.unwrap_or_default()
	}

	pub fn save(&self, config_dir: &PathBuf) {
		let _ = fs::create_dir_all(config_dir);
		let path = config_dir.join("dida-settings.json");
		if let Ok(json) = serde_json::to_string_pretty(self) {
			let _ = fs::write(path, json);
		}
	}

	/// 把当前 data_root 记入历史（最近在前、去重、上限 10 条）。
	/// 在一切设置 data_root 的入口调用（选目录、历史切换、首次启动）。
	pub fn touch_root_history(&mut self) {
		if self.data_root.is_empty() {
			return;
		}
		self.data_root_history
			.retain(|p| !p.eq_ignore_ascii_case(&self.data_root));
		self.data_root_history.insert(0, self.data_root.clone());
		self.data_root_history.truncate(10);
	}
}
