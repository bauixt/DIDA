//! 便签浮窗：无边框透明置顶窗口，一便签一窗口。
//! 窗口 label 由 rel 哈希生成（rel 含中文/`.md`，不能直接作 label）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::memo;
use crate::{files, App};

pub const DEFAULT_MEMO_COLOR: &str = "#1c2733";
pub const DEFAULT_MEMO_OPACITY: u32 = 80;
const DEFAULT_W: f64 = 300.0;
const DEFAULT_H: f64 = 240.0;

/// 浮窗首屏初始化数据（float.html 加载后 invoke float_init 取走）
#[derive(Serialize, Clone)]
pub struct FloatData {
	pub rel: String,
	pub title: String,
	pub color: String,
	pub opacity: u32,
	pub body: String,
	/// 任务状态（未开始/进行中/已完成/已放弃），空 = 未设置（前端按默认「进行中」显示）
	pub status: String,
}

pub struct FloatState {
	/// label → 待取的初始化数据
	pub init: Mutex<HashMap<String, FloatData>>,
	/// label → rel（关闭存 bounds、正文/外观/改名命令都靠它反查）
	pub rel_by_label: Mutex<HashMap<String, String>>,
}

impl FloatState {
	pub fn new() -> Self {
		Self {
			init: Mutex::new(HashMap::new()),
			rel_by_label: Mutex::new(HashMap::new()),
		}
	}

	pub fn label_for(&self, rel: &str) -> String {
		use std::hash::{Hash, Hasher};
		let mut h = std::collections::hash_map::DefaultHasher::new();
		rel.hash(&mut h);
		format!("float-{:016x}", h.finish())
	}
}

/// 根目录（含空检查）+ rel 越界校验，返回绝对路径
fn checked_abs(app: &AppHandle, rel: &str) -> Result<PathBuf, String> {
	let state = app.state::<App>();
	let root = state.settings.lock().unwrap().data_root.clone();
	if root.is_empty() {
		return Err("尚未选择数据根目录".into());
	}
	let abs = files::abs_path(&root, rel);
	if !files::within_root(Path::new(&root), &abs) {
		return Err("路径越界".into());
	}
	Ok(abs)
}

fn rel_of_window(app: &AppHandle, window: &WebviewWindow) -> Result<String, String> {
	let floats = app.state::<FloatState>();
	let rel = floats
		.rel_by_label
		.lock()
		.unwrap()
		.get(window.label())
		.cloned();
	rel.ok_or_else(|| "浮窗未登记".into())
}

fn read_memo(abs: &Path) -> String {
	std::fs::read_to_string(abs)
		.unwrap_or_default()
		.replace("\r\n", "\n")
}

/// 文件系统创建时间 → 本地日期 YYYY-MM-DD（取不到返回空串）
fn file_created_str(abs: &Path) -> String {
	std::fs::metadata(abs)
		.and_then(|md| md.created())
		.ok()
		.map(|ct| {
			let dt: chrono::DateTime<chrono::Local> = ct.into();
			dt.format("%Y-%m-%d").to_string()
		})
		.unwrap_or_default()
}

/// 主显示器靠右、上下居中的默认落点（逻辑坐标；取不到显示器时退回左上角）
fn right_center(app: &AppHandle, w: f64, h: f64) -> (f64, f64) {
	let Ok(Some(m)) = app.primary_monitor() else {
		return (120.0, 120.0);
	};
	let sf = m.scale_factor();
	let mw = m.size().width as f64 / sf;
	let mh = m.size().height as f64 / sf;
	let mx = m.position().x as f64 / sf;
	let my = m.position().y as f64 / sf;
	let margin = 48.0;
	(mx + (mw - w - margin).max(margin), my + (mh - h) / 2.0)
}

/// 浮窗落点优先级：该便签自己的位置记忆 > 上次关闭的浮窗位置 > 屏幕靠右居中。
/// 返回逻辑坐标与尺寸。
fn spawn_rect(app: &AppHandle, rel: &str) -> (f64, f64, f64, f64) {
	let state = app.state::<App>();
	let (per_rel, last_closed) = {
		let s = state.settings.lock().unwrap();
		(s.float_bounds.get(rel).copied(), s.last_closed_bounds)
	};
	let (x, y, w, h) = match per_rel {
		Some(b) => (b.x, b.y, b.width, b.height),
		None => match last_closed {
			Some(b) => (b.x, b.y, DEFAULT_W, DEFAULT_H),
			None => {
				let (x, y) = right_center(app, DEFAULT_W, DEFAULT_H);
				(Some(x), Some(y), DEFAULT_W, DEFAULT_H)
			}
		},
	};
	match (x, y) {
		(Some(x), Some(y)) => (x, y, w, h),
		// 旧数据缺 x/y（理论上不会出现）：位置退一级，尺寸保留
		_ => {
			let (fx, fy) = match last_closed {
				Some(b) => (b.x.unwrap_or(120.0), b.y.unwrap_or(120.0)),
				None => right_center(app, w, h),
			};
			(fx, fy, w, h)
		}
	}
}

/// 切换数据根目录时调用：关闭全部便签浮窗。
/// 浮窗只记相对路径、按当前根目录解析绝对路径；不关掉的话，
/// 切到另一个也有同名文件的文件夹时浮窗会"变脸"，甚至可能把输入写进别的文件夹。
/// 关闭走正常 close 流程，位置记忆照常落盘，切回来原位置恢复。
pub fn close_all_floats(app: &AppHandle) {
	let floats = app.state::<FloatState>();
	let labels: Vec<String> = floats.rel_by_label.lock().unwrap().keys().cloned().collect();
	for label in labels {
		if let Some(win) = app.get_webview_window(&label) {
			let _ = win.close();
		}
	}
}

/// 创建/唤起一张便签浮窗（命令与快捷键共用）。
/// 注意：内部会阻塞等待窗口创建完成，绝不能在主线程调用
/// （同步命令跑在主线程，会把 WebviewWindowBuilder::build() 死锁）——
/// 因此相关命令全部声明为 async，调用方（托盘/快捷键）也 spawn 到异步线程。
pub fn show_float(app: &AppHandle, rel: String) -> Result<(), String> {
	eprintln!("[dida] show_float 开始 rel={rel}");
	let abs = checked_abs(app, &rel)?;
	let floats = app.state::<FloatState>();
	let label = floats.label_for(&rel);
	if let Some(win) = app.get_webview_window(&label) {
		let _ = win.unminimize();
		let _ = win.show();
		let _ = win.set_focus();
		return Ok(());
	}
	if !abs.exists() {
		return Err(format!("便签不存在：{rel}"));
	}
	let raw = read_memo(&abs);
	let m = memo::parse(&raw);
	// 创建时间：frontmatter 无则回填文件系统创建时间（属性交给 Obsidian 查看，浮窗不展示）
	if m.created.is_none() {
		let c = file_created_str(&abs);
		if !c.is_empty() {
			let out = memo::set_meta(&raw, &c, "", "", "");
			let _ = std::fs::write(&abs, &out);
		}
	}
	// 外观优先级：frontmatter > 设置里记住的最近外观 > 默认
	let (color, opacity) = {
		let st = app.state::<App>();
		let s = st.settings.lock().unwrap();
		(
			m.color
				.or(s.last_look.color.clone())
				.unwrap_or_else(|| DEFAULT_MEMO_COLOR.to_string()),
			m.opacity.or(s.last_look.opacity).unwrap_or(DEFAULT_MEMO_OPACITY),
		)
	};
	let title = rel
		.rsplit('/')
		.next()
		.unwrap_or(&rel)
		.trim_end_matches(".md")
		.to_string();

	let (x, y, w, h) = spawn_rect(app, &rel);

	let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("float.html".into()))
		.title(&title)
		.inner_size(w, h)
		.position(x, y)
		.decorations(false)
		.transparent(true)
		.shadow(false) // 透明窗+圆角：DWM 阴影会画在矩形边界上，四角出现颜色残留
		.always_on_top(true)
		.maximizable(false)
		.visible(false) // 页面加载完再 show（on_page_load 回调里），避免透明窗闪白/不渲染
		.on_page_load(|w, payload| {
			eprintln!("[dida] 浮窗页面加载事件 {}: {:?}", w.label(), payload.event());
		})
		.build()
		.map_err(|e| format!("创建浮窗失败: {e}"))?;
	eprintln!("[dida] 浮窗窗口已创建 {label}，调用 show()");
	let r = win.show();
	eprintln!("[dida] show() 结果: {r:?}");
	let _ = win.set_focus();

	floats
		.init
		.lock()
		.unwrap()
		.insert(label.clone(), FloatData {
			rel: rel.clone(),
			title,
			color,
			opacity,
			body: m.body,
			status: m.status.clone().unwrap_or_default(),
		});
	floats.rel_by_label.lock().unwrap().insert(label, rel.clone());

	// 记住最近打开的便签（显隐快捷键无浮窗时开它）
	let state = app.state::<App>();
	let mut s = state.settings.lock().unwrap();
	s.last_float_memo = rel;
	s.save(&state.config_dir);
	Ok(())
}

// ---------- 命令 ----------

#[tauri::command]
pub async fn float_show(app: AppHandle, rel: String) -> Result<(), String> {
	show_float(&app, rel)
}

/// float.html 加载后取自己的初始化数据（按调用窗口的 label 反查）
#[tauri::command]
pub fn float_init(app: AppHandle, window: WebviewWindow) -> Result<FloatData, String> {
	eprintln!("[dida] float_init 被调用，窗口 {}", window.label());
	let floats = app.state::<FloatState>();
	let data = floats
		.init
		.lock()
		.unwrap()
		.get(window.label())
		.cloned();
	data.ok_or_else(|| "浮窗未初始化".into())
}

/// 保存正文：frontmatter 原样保留，只替换正文。返回写盘后的完整内容（供 lastSaved 对齐）
#[tauri::command]
pub fn float_save_body(
	app: AppHandle,
	window: WebviewWindow,
	body: String,
) -> Result<String, String> {
	let rel = rel_of_window(&app, &window)?;
	let abs = checked_abs(&app, &rel)?;
	let raw = read_memo(&abs);
	let out = memo::replace_body(&raw, &body);
	std::fs::write(&abs, &out).map_err(|e| format!("保存失败: {e}"))?;
	Ok(out)
}

/// 保存外观：写回 frontmatter + 记住最近外观（新便签沿用）。返回写盘后的完整内容
#[tauri::command]
pub fn float_save_look(
	app: AppHandle,
	window: WebviewWindow,
	color: String,
	opacity: u32,
) -> Result<String, String> {
	let rel = rel_of_window(&app, &window)?;
	let abs = checked_abs(&app, &rel)?;
	let raw = read_memo(&abs);
	let opacity = opacity.clamp(30, 100);
	let out = memo::set_look(&raw, &color, opacity);
	std::fs::write(&abs, &out).map_err(|e| format!("外观保存失败: {e}"))?;
	let state = app.state::<App>();
	let mut s = state.settings.lock().unwrap();
	s.last_look = crate::settings::LookHint {
		color: if color.is_empty() { None } else { Some(color) },
		opacity: Some(opacity),
	};
	s.save(&state.config_dir);
	Ok(out)
}

/// 保存任务状态：只重写 frontmatter 的 status，保留其他属性与正文。返回写盘后的完整内容
#[tauri::command]
pub fn float_save_status(app: AppHandle, window: WebviewWindow, status: String) -> Result<String, String> {
	let rel = rel_of_window(&app, &window)?;
	let abs = checked_abs(&app, &rel)?;
	let raw = read_memo(&abs);
	let m = memo::parse(&raw);
	let out = memo::set_meta(
		&raw,
		m.created.as_deref().unwrap_or(""),
		m.due.as_deref().unwrap_or(""),
		m.time.as_deref().unwrap_or(""),
		&status,
	);
	std::fs::write(&abs, &out).map_err(|e| format!("状态保存失败: {e}"))?;
	Ok(out)
}

/// 浮窗内改名：同一目录下重命名文件，迁移浮窗登记与位置记忆。返回新 rel
#[tauri::command]
pub fn float_rename(
	app: AppHandle,
	window: WebviewWindow,
	new_title: String,
) -> Result<String, String> {
	let floats = app.state::<FloatState>();
	let label = window.label().to_string();
	let old_rel = rel_of_window(&app, &window)?;
	let dir = match old_rel.rfind('/') {
		Some(i) => old_rel[..i + 1].to_string(),
		None => String::new(),
	};
	let name = new_title.trim().replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "-");
	if name.is_empty() {
		return Err("名称不能为空".into());
	}
	let new_rel = format!("{dir}{name}.md");
	if new_rel == old_rel {
		return Ok(old_rel);
	}
	let old_abs = checked_abs(&app, &old_rel)?;
	let new_abs = checked_abs(&app, &new_rel)?;
	if new_abs.exists() {
		return Err("同名便签已存在".into());
	}
	std::fs::rename(&old_abs, &new_abs).map_err(|e| format!("改名失败: {e}"))?;
	// 迁移登记与位置记忆（label 不变，窗口继续用）
	floats.rel_by_label.lock().unwrap().insert(label.clone(), new_rel.clone());
	floats.init.lock().unwrap().entry(label).and_modify(|d| {
		d.rel = new_rel.clone();
		d.title = name;
	});
	let state = app.state::<App>();
	let mut s = state.settings.lock().unwrap();
	if let Some(b) = s.float_bounds.remove(&old_rel) {
		s.float_bounds.insert(new_rel.clone(), b);
	}
	if s.last_float_memo == old_rel {
		s.last_float_memo = new_rel.clone();
	}
	s.save(&state.config_dir);
	Ok(new_rel)
}

/// 外部修改轮询用：读当前文件原始内容（文件不存在返回空串）
#[tauri::command]
pub fn float_read_raw(app: AppHandle, window: WebviewWindow) -> Result<String, String> {
	let rel = rel_of_window(&app, &window)?;
	let abs = checked_abs(&app, &rel)?;
	if !abs.exists() {
		return Ok(String::new());
	}
	Ok(read_memo(&abs))
}

/// 按嵌入名找图片：便签目录/attachments/ 与便签目录本身。返回绝对路径
#[tauri::command]
pub fn float_find_image(
	app: AppHandle,
	window: WebviewWindow,
	name: String,
) -> Result<Option<String>, String> {
	let rel = rel_of_window(&app, &window)?;
	let abs = checked_abs(&app, &rel)?;
	let dir = abs.parent().unwrap_or(Path::new("/"));
	for cand in [dir.join("attachments").join(&name), dir.join(&name)] {
		if cand.exists() {
			return Ok(Some(cand.to_string_lossy().to_string()));
		}
	}
	Ok(None)
}

/// 粘贴图片落盘：写入便签目录/attachments/。返回绝对路径
#[tauri::command]
pub fn float_save_attachment(
	app: AppHandle,
	window: WebviewWindow,
	name: String,
	data: String,
) -> Result<String, String> {
	let rel = rel_of_window(&app, &window)?;
	let abs = checked_abs(&app, &rel)?;
	let dir = abs.parent().unwrap_or(Path::new("/")).join("attachments");
	std::fs::create_dir_all(&dir).map_err(|e| format!("建附件目录失败: {e}"))?;
	let bytes = base64::engine::general_purpose::STANDARD
		.decode(data.as_bytes())
		.map_err(|e| format!("图片数据解码失败: {e}"))?;
	let path = dir.join(&name);
	std::fs::write(&path, bytes).map_err(|e| format!("图片写盘失败: {e}"))?;
	Ok(path.to_string_lossy().to_string())
}

/// 图片 → dataURL（限定根目录内，防任意文件读取）
#[tauri::command]
pub fn float_read_dataurl(app: AppHandle, path: String) -> Result<String, String> {
	let state = app.state::<App>();
	let root = state.settings.lock().unwrap().data_root.clone();
	let p = PathBuf::from(&path);
	if !files::within_root(Path::new(&root), &p) {
		return Err("路径越界".into());
	}
	let bytes = std::fs::read(&p).map_err(|e| format!("读图失败: {e}"))?;
	let ext = p
		.extension()
		.map(|e| e.to_string_lossy().to_lowercase())
		.unwrap_or_default();
	let mime = match ext.as_str() {
		"jpg" | "jpeg" => "jpeg",
		"gif" => "gif",
		"webp" => "webp",
		"bmp" => "bmp",
		"svg" => "svg+xml",
		_ => "png",
	};
	let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
	Ok(format!("data:image/{mime};base64,{b64}"))
}

/// 归档/恢复便签：文件移入/移出 `_archive/` 收纳目录（路径即归档状态）。
/// 目标位置已被同名文件占用时自动加 `-2`/`-3` 后缀，不打扰用户。
/// 归档时销毁其浮窗：位置记忆随 close 事件存到原 rel 键，恢复后无缝命中。
/// 返回移动后的新 rel。
#[tauri::command]
pub fn memo_set_archived(app: AppHandle, rel: String, archived: bool) -> Result<String, String> {
	let floats = app.state::<FloatState>();
	let state = app.state::<App>();
	let root = state.settings.lock().unwrap().data_root.clone();
	if root.is_empty() {
		return Err("尚未选择数据根目录".into());
	}
	let root_path = Path::new(&root);
	let (old_rel, new_rel) = if archived {
		if files::is_archived(&rel) {
			return Err("该便签已归档".into());
		}
		(rel.clone(), format!("{}/{rel}", files::ARCHIVE_DIR))
	} else {
		if !files::is_archived(&rel) {
			return Err("该便签不在归档目录中".into());
		}
		(rel.clone(), rel[files::ARCHIVE_DIR.len() + 1..].to_string())
	};
	let old_abs = files::abs_path(&root, &old_rel);
	let mut new_abs = files::abs_path(&root, &new_rel);
	if !files::within_root(root_path, &old_abs) || !files::within_root(root_path, &new_abs) {
		return Err("路径越界".into());
	}
	if !old_abs.is_file() {
		return Err("便签不存在".into());
	}
	// 目标被占用 → 自动加数字后缀
	if new_abs.exists() {
		let stem = new_abs
			.file_stem()
			.map(|s| s.to_string_lossy().to_string())
			.unwrap_or_default();
		let ext = new_abs
			.extension()
			.map(|s| s.to_string_lossy().to_string())
			.unwrap_or_else(|| "md".into());
		let dir = new_abs.parent().map(|p| p.to_path_buf()).unwrap_or_default();
		let mut i = 2;
		loop {
			let cand = dir.join(format!("{stem}-{i}.{ext}"));
			if !cand.exists() {
				new_abs = cand;
				break;
			}
			i += 1;
		}
	}
	if let Some(dir) = new_abs.parent() {
		std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败: {e}"))?;
	}
	// 先销毁浮窗再移动文件：销毁时 close 事件把位置记忆存到原 rel 键，
	// 恢复后 rel 相同，无缝命中（窗口内残留的 300ms 防抖写盘会落在旧路径，
	// 写盘失败静默无害，正文已随文件搬走）
	let label = floats.label_for(&old_rel);
	if let Some(win) = app.get_webview_window(&label) {
		let _ = win.close();
	}
	std::fs::rename(&old_abs, &new_abs).map_err(|e| format!("移动失败: {e}"))?;
	let final_rel = new_abs
		.strip_prefix(root_path)
		.map(|r| r.to_string_lossy().replace('\\', "/"))
		.unwrap_or(new_rel);
	// 最近浮窗便签若被归档则置空，显隐快捷键会回退到最近的未归档便签
	let mut s = state.settings.lock().unwrap();
	if archived && s.last_float_memo == old_rel {
		s.last_float_memo.clear();
	}
	s.save(&state.config_dir);
	Ok(final_rel)
}

/// 显隐全部浮窗：无浮窗→开最近一张；有隐藏的→全部拉出；全部可见→全部隐藏
/// （可能经由 show_float 创建窗口，必须 async 脱离主线程）
#[tauri::command]
pub async fn float_toggle_all(app: AppHandle) -> Result<(), String> {
	let floats = app.state::<FloatState>();
	let labels: Vec<String> = floats.rel_by_label.lock().unwrap().keys().cloned().collect();
	let wins: Vec<WebviewWindow> = labels.iter().filter_map(|l| app.get_webview_window(l)).collect();
	if wins.is_empty() {
		let state = app.state::<App>();
		let (last, root) = {
			let s = state.settings.lock().unwrap();
			(s.last_float_memo.clone(), s.data_root.clone())
		};
		// 最近浮窗便签仍有效（未归档且文件在）→ 直接开；
		// 否则回退到 mtime 最新的未归档便签（已收纳的不主动拉出）
		if !last.is_empty()
			&& !files::is_archived(&last)
			&& files::abs_path(&root, &last).is_file()
		{
			return show_float(&app, last);
		}
		let mut best: Option<(String, u64)> = None;
		for f in files::files_list(&root) {
			if files::is_archived(&f.rel) {
				continue;
			}
			if best.as_ref().map(|(_, m)| f.mtime > *m).unwrap_or(true) {
				best = Some((f.rel, f.mtime));
			}
		}
		return match best {
			Some((rel, _)) => show_float(&app, rel),
			None => Err("没有可显示的便签（已归档的收在列表底部）".into()),
		};
	}
	let any_hidden = wins
		.iter()
		.any(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false));
	for w in wins {
		if any_hidden {
			let _ = w.unminimize();
			let _ = w.show();
			let _ = w.set_focus();
		} else {
			let _ = w.hide();
		}
	}
	Ok(())
}

/// 快捷新建：根目录下建「便签-MMDD-HHMMSS.md」并弹出浮窗
/// （内部创建窗口，必须 async 脱离主线程）
#[tauri::command]
pub async fn float_quick_create(app: AppHandle) -> Result<(), String> {
	let state = app.state::<App>();
	let root = state.settings.lock().unwrap().data_root.clone();
	if root.is_empty() {
		return Err("尚未选择数据根目录".into());
	}
	let name = format!("便签-{}", chrono::Local::now().format("%m%d-%H%M%S"));
	let mut rel = format!("{name}.md");
	let mut i = 2;
	while Path::new(&root).join(&rel).exists() {
		rel = format!("{name}-{i}.md");
		i += 1;
	}
	// 初始化属性：创建时间 + 任务状态（计划完成时间由日历/弹层后续设置）
	let today = chrono::Local::now().format("%Y-%m-%d").to_string();
	let content = format!("---\ncreated: {today}\nstatus: 进行中\n---\n");
	std::fs::write(Path::new(&root).join(&rel), content).map_err(|e| format!("创建失败: {e}"))?;
	show_float(&app, rel)
}

