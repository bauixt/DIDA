//! DIDA（Tauri 版）主进程：主窗口、设置存储、数据根目录文件 CRUD、
//! 变更监视、便签浮窗、托盘、全局快捷键。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod float;
mod memo;
mod settings;

use settings::Settings;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub struct App {
	pub settings: Mutex<Settings>,
	pub config_dir: PathBuf,
}

impl App {
	fn with_root<R>(&self, rel: &str, f: impl FnOnce(&Path) -> Result<R, String>) -> Result<R, String> {
		let root = self.settings.lock().unwrap().data_root.clone();
		if root.is_empty() {
			return Err("尚未选择数据根目录".into());
		}
		let abs = files::abs_path(&root, rel);
		if !files::within_root(Path::new(&root), &abs) {
			return Err("路径越界".into());
		}
		f(&abs)
	}

	fn with_root_pair<R>(
		&self,
		old_rel: &str,
		new_rel: &str,
		f: impl FnOnce(&Path, &Path) -> Result<R, String>,
	) -> Result<R, String> {
		let root = self.settings.lock().unwrap().data_root.clone();
		if root.is_empty() {
			return Err("尚未选择数据根目录".into());
		}
		let root_path = Path::new(&root);
		let o = files::abs_path(&root, old_rel);
		let n = files::abs_path(&root, new_rel);
		if !files::within_root(root_path, &o) || !files::within_root(root_path, &n) {
			return Err("路径越界".into());
		}
		f(&o, &n)
	}
}

// ---------- 全局快捷键 ----------

/// 按设置注册两个全局快捷键（"Ctrl" 归一化为 Tauri 认识的 "Control"）
fn register_shortcuts(app: &AppHandle) {
	let gs = app.global_shortcut();
	let _ = gs.unregister_all();
	let state = app.state::<App>();
	let (toggle, new) = {
		let s = state.settings.lock().unwrap();
		(
			s.global_toggle_hotkey.trim().to_string(),
			s.global_new_memo_hotkey.trim().to_string(),
		)
	};
	for (acc, action) in [(toggle, "toggle"), (new, "new")] {
		if acc.is_empty() {
			continue; // 留空 = 停用
		}
		let norm = acc
			.replace("CmdOrCtrl", "Control")
			.replace("Ctrl", "Control")
			.replace("Cmd", "Super")
			.replace("Meta", "Super");
		let Ok(sc) = Shortcut::from_str(&norm) else {
			continue;
		};
		let r = gs.on_shortcut(sc, move |app, _sc, event| {
			if event.state == ShortcutState::Pressed {
				// 创建窗口的操作不能在回调线程（可能是主线程）执行，spawn 到异步线程
				let h = app.clone();
				tauri::async_runtime::spawn(async move {
					if action == "toggle" {
						let _ = float::float_toggle_all(h).await;
					} else {
						let _ = float::float_quick_create(h).await;
					}
				});
			}
		});
		if let Err(e) = r {
			eprintln!("[dida] 快捷键注册失败：{acc}（可能被其他程序占用）: {e}");
		} else {
			eprintln!("[dida] 已注册全局快捷键 {acc} → {action}");
		}
	}
}

// ---------- 设置 ----------

#[tauri::command]
fn settings_get(state: State<App>) -> Settings {
	state.settings.lock().unwrap().clone()
}

/// 字段级合并（前端只传要改的字段），保存后返回全量；快捷键变化则重新注册
#[tauri::command]
fn settings_set(app: AppHandle, state: State<App>, patch: serde_json::Value) -> Settings {
	let mut s = state.settings.lock().unwrap();
	let mut cur = serde_json::to_value(&*s).expect("settings 序列化");
	if let (Some(a), Some(b)) = (cur.as_object_mut(), patch.as_object()) {
		for (k, v) in b {
			a.insert(k.clone(), v.clone());
		}
	}
	*s = serde_json::from_value(cur).expect("settings 反序列化");
	s.save(&state.config_dir);
	let hotkey_changed = patch.get("globalToggleHotkey").is_some()
		|| patch.get("globalNewMemoHotkey").is_some();
	drop(s);
	if hotkey_changed {
		register_shortcuts(&app);
	}
	state.settings.lock().unwrap().clone()
}

// ---------- 数据根目录 ----------

/// 用系统文件管理器打开数据根目录（笔记存储文件夹）。
/// 不走 opener 插件：open_path 打开目录在 Windows 上存在静默失败的情况，
/// 且前端 invoke 错误此前被 void 吞掉，表现为"点击没反应"。
/// explorer 是 GUI 子系统程序，spawn 不会产生控制台窗口。
#[tauri::command]
fn open_root(state: State<App>) -> Result<(), String> {
	let root = state.settings.lock().unwrap().data_root.clone();
	if root.is_empty() {
		return Err("尚未设置笔记存储目录".into());
	}
	#[cfg(target_os = "windows")]
	std::process::Command::new("explorer")
		.arg(&root)
		.spawn()
		.map(|_| ())
		.map_err(|e| format!("无法打开文件夹: {e}"))?;
	#[cfg(not(target_os = "windows"))]
	tauri_plugin_opener::open_path(&root, None::<&str>)
		.map_err(|e| format!("无法打开文件夹: {e}"))?;
	Ok(())
}

#[tauri::command]
async fn dir_choose_root(app: AppHandle) -> Option<String> {
	let picked = app.dialog().file().blocking_pick_folder()?;
	let p = picked.into_path().ok()?;
	let state = app.state::<App>();
	let root = p.to_string_lossy().to_string();
	{
		let mut s = state.settings.lock().unwrap();
		s.data_root = root.clone();
		s.touch_root_history();
		s.save(&state.config_dir);
	}
	float::close_all_floats(&app);
	files::start_watcher(app.clone(), p);
	let _ = app.emit("notify", "数据根目录已设置");
	// 通知前端重新拉取列表（启动时根目录为空，前端拿到的是空列表）
	let _ = app.emit("files-changed", ());
	Some(root)
}

/// 从历史列表切换数据根目录：校验文件夹存在 → 更新设置并记入历史 → 重启监视 → 通知前端刷新。
/// 历史条目的删除走 settings_set（dataRootHistory 字段），本命令不负责。
#[tauri::command]
async fn dir_set_root(app: AppHandle, path: String) -> Result<Settings, String> {
	let p = PathBuf::from(&path);
	if !p.is_dir() {
		return Err(format!("文件夹不存在：{path}"));
	}
	let state = app.state::<App>();
	{
		let mut s = state.settings.lock().unwrap();
		if s.data_root.eq_ignore_ascii_case(&path) {
			return Ok(s.clone());
		}
		s.data_root = path.clone();
		s.touch_root_history();
		s.save(&state.config_dir);
	}
	float::close_all_floats(&app);
	files::start_watcher(app.clone(), p);
	let _ = app.emit("files-changed", ());
	let updated = state.settings.lock().unwrap().clone();
	Ok(updated)
}

// ---------- 文件 CRUD（路径一律限定在根目录内） ----------

#[tauri::command]
fn files_list(state: State<App>) -> Result<Vec<files::FileEntry>, String> {
	let root = state.settings.lock().unwrap().data_root.clone();
	if root.is_empty() {
		return Ok(Vec::new());
	}
	Ok(files::files_list(&root))
}

#[tauri::command]
fn dirs_list(state: State<App>) -> Vec<String> {
	let root = state.settings.lock().unwrap().data_root.clone();
	if root.is_empty() {
		return vec![String::new()];
	}
	files::dirs_list(&root)
}

#[tauri::command]
fn file_read(state: State<App>, rel: String) -> Result<String, String> {
	state.with_root(&rel, |p| fs_read(p))
}

#[tauri::command]
fn file_write(state: State<App>, rel: String, content: String) -> Result<(), String> {
	state.with_root(&rel, |p| {
		if let Some(dir) = p.parent() {
			let _ = std::fs::create_dir_all(dir);
		}
		std::fs::write(p, content).map_err(|e| e.to_string())
	})
}

#[tauri::command]
fn file_create(state: State<App>, rel: String, content: String) -> Result<(), String> {
	state.with_root(&rel, |p| {
		if p.exists() {
			return Err("同名文件已存在".into());
		}
		if let Some(dir) = p.parent() {
			let _ = std::fs::create_dir_all(dir);
		}
		std::fs::write(p, content).map_err(|e| e.to_string())
	})
}

#[tauri::command]
fn file_rename(state: State<App>, old_rel: String, new_rel: String) -> Result<(), String> {
	state.with_root_pair(&old_rel, &new_rel, |o, n| {
		if n.exists() {
			return Err("同名文件已存在".into());
		}
		if let Some(dir) = n.parent() {
			let _ = std::fs::create_dir_all(dir);
		}
		std::fs::rename(o, n).map_err(|e| e.to_string())
	})
}

#[tauri::command]
fn file_delete(state: State<App>, rel: String) -> Result<(), String> {
	// 移入系统回收站（可还原），不是直接抹除
	state.with_root(&rel, |p| trash::delete(p).map_err(|e| e.to_string()))
}

fn fs_read(p: &Path) -> Result<String, String> {
	std::fs::read_to_string(p).map_err(|e| e.to_string())
}

fn main() {
	tauri::Builder::default()
		// 单实例锁：禁止重复启动多份进程。多实例各自维护浮窗登记，而全局快捷键
		// 只有一个实例能注册成功——之前双击多次会起多个实例，快捷键管不到别的
		// 实例的浮窗（表现为"按快捷键无法隐藏便签"，还会莫名弹出最近便签）。
		// 重复启动 → 聚焦已有实例的主窗口，不再起新进程。
		.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
			if let Some(w) = app.get_webview_window("main") {
				let _ = w.unminimize();
				let _ = w.show();
				let _ = w.set_focus();
			}
		}))
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_global_shortcut::Builder::new().build())
		.plugin(tauri_plugin_opener::init())
		.invoke_handler(tauri::generate_handler![
			settings_get,
			settings_set,
			open_root,
			dir_choose_root,
			dir_set_root,
			files_list,
			dirs_list,
			file_read,
			file_write,
			file_create,
			file_rename,
			file_delete,
			float::float_show,
			float::float_init,
			float::float_save_body,
			float::float_save_look,
			float::float_save_status,
			float::float_rename,
			float::float_read_raw,
			float::float_find_image,
			float::float_save_attachment,
			float::float_read_dataurl,
			float::float_toggle_all,
			float::float_quick_create,
			float::memo_set_archived
		])
		// 浮窗关闭时存位置尺寸并清理登记；主窗口关闭 → 隐藏到托盘
		.on_window_event(|window, event| {
			let label = window.label().to_string();
			if label == "main" {
				if let WindowEvent::CloseRequested { api, .. } = event {
					api.prevent_close();
					let _ = window.hide();
				}
				return;
			}
			if !label.starts_with("float-") {
				return;
			}
			match event {
				WindowEvent::CloseRequested { .. } => {
					let app = window.app_handle();
					let floats = app.state::<float::FloatState>();
					let Some(rel) = floats.rel_by_label.lock().unwrap().get(&label).cloned() else {
						return;
					};
					if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
						let scale = window.scale_factor().unwrap_or(1.0);
						let state = app.state::<App>();
						let bounds = settings::Bounds {
							x: Some(pos.x as f64 / scale),
							y: Some(pos.y as f64 / scale),
							width: size.width as f64 / scale,
							height: size.height as f64 / scale,
						};
						let mut s = state.settings.lock().unwrap();
						s.float_bounds.insert(rel, bounds);
						// 全新便签的默认落点：优先上次关闭的位置
						s.last_closed_bounds = Some(bounds);
						s.save(&state.config_dir);
					}
				}
				WindowEvent::Destroyed => {
					let app = window.app_handle();
					let floats = app.state::<float::FloatState>();
					floats.rel_by_label.lock().unwrap().remove(&label);
					floats.init.lock().unwrap().remove(&label);
				}
				_ => {}
			}
		})
		.setup(|app| {
			let config_dir = app.path().app_config_dir()?;
			let s = Settings::load(&config_dir);
			let root = s.data_root.clone();
			app.manage(App {
				settings: Mutex::new(s),
				config_dir: config_dir.clone(),
			});
			app.manage(float::FloatState::new());

			let handle = app.handle().clone();
			if root.is_empty() {
				// 首次启动：后台线程弹目录选择（选目录不能阻塞主线程）
				std::thread::spawn(move || {
					let picked = handle.dialog().file().blocking_pick_folder();
					let Some(fp) = picked else {
						handle.exit(0);
						return;
					};
					let Ok(p) = fp.into_path() else {
						handle.exit(0);
						return;
					};
					let state = handle.state::<App>();
					{
						let mut s = state.settings.lock().unwrap();
						s.data_root = p.to_string_lossy().to_string();
						s.touch_root_history();
						s.save(&state.config_dir);
					}
					files::start_watcher(handle.clone(), p);
					let _ = handle.emit("notify", "数据根目录已设置，开始使用吧");
					let _ = handle.emit("files-changed", ());
				});
			} else {
				files::start_watcher(handle, PathBuf::from(&root));
			}

			register_shortcuts(app.handle());

			// 托盘：显示主窗口 / 显隐便签 / 新建便签 / 退出
			let show_i = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
			let toggle_i = MenuItem::with_id(app, "toggle", "显隐便签浮窗", true, None::<&str>)?;
			let new_i = MenuItem::with_id(app, "new", "新建便签", true, None::<&str>)?;
			let quit_i = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
			let menu = Menu::with_items(app, &[&show_i, &toggle_i, &new_i, &quit_i])?;
			TrayIconBuilder::with_id("dida-tray")
				.icon(app.default_window_icon().expect("缺应用图标").clone())
				.tooltip("DIDA")
				.menu(&menu)
				.show_menu_on_left_click(false)
				.on_menu_event(|app, event| {
					match event.id.as_ref() {
						"show" => {
							if let Some(w) = app.get_webview_window("main") {
								let _ = w.show();
								let _ = w.unminimize();
								let _ = w.set_focus();
							}
						}
						"toggle" => {
							let h = app.clone();
							tauri::async_runtime::spawn(async move {
								let _ = float::float_toggle_all(h).await;
							});
						}
						"new" => {
							let h = app.clone();
							tauri::async_runtime::spawn(async move {
								let _ = float::float_quick_create(h).await;
							});
						}
						"quit" => app.exit(0),
						_ => {}
					}
				})
				.on_tray_icon_event(|tray, event| {
					// 左键单击托盘 → 唤起主窗口
					if let TrayIconEvent::Click {
						button: MouseButton::Left,
						button_state: MouseButtonState::Up,
						..
					} = event
					{
						let app = tray.app_handle();
						if let Some(w) = app.get_webview_window("main") {
							let _ = w.show();
							let _ = w.unminimize();
							let _ = w.set_focus();
						}
					}
				})
				.build(app)?;
			Ok(())
		})
		.run(tauri::generate_context!())
		.expect("error while running tauri application");
}
