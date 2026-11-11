//! 数据根目录下的文件操作：遍历、CRUD、越界检查、变更监视。

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Clone)]
pub struct FileEntry {
	pub rel: String,
	pub mtime: u64,
}

/// 相对路径 → 绝对路径（根目录来自设置）
pub fn abs_path(root: &str, rel: &str) -> PathBuf {
    PathBuf::from(root).join(rel)
}

/// 已归档便签的收纳目录（根目录下，固定名；与前端 shared/types.ts 的 ARCHIVE_DIR 保持一致）
pub const ARCHIVE_DIR: &str = "_archive";

/// rel 是否位于收纳目录内（路径即归档状态，frontmatter 无需额外标记）
pub fn is_archived(rel: &str) -> bool {
    rel == ARCHIVE_DIR || rel.starts_with(&format!("{ARCHIVE_DIR}/"))
}

/// 越界检查：路径必须落在根目录内（且不是根目录本身）
pub fn within_root(root: &Path, p: &Path) -> bool {
	match p.strip_prefix(root) {
		Ok(rel) => {
			if rel.as_os_str().is_empty() {
				return false;
			}
			rel.components().all(|c| {
				!matches!(
					c,
					std::path::Component::ParentDir
						| std::path::Component::RootDir
						| std::path::Component::Prefix(_)
				)
			})
		}
		Err(_) => false,
	}
}

/// 递归列出根目录下全部 .md 的相对路径（/ 分隔，跳过隐藏项）
pub fn list_markdown(dir: &Path, base: &str, out: &mut Vec<String>) {
	let entries = match fs::read_dir(dir) {
		Ok(e) => e,
		Err(_) => return,
	};
	for e in entries.flatten() {
		let name = e.file_name().to_string_lossy().to_string();
		if name.starts_with('.') {
			continue;
		}
		let rel = if base.is_empty() {
			name.clone()
		} else {
			format!("{}/{}", base, name)
		};
		let p = e.path();
		if p.is_dir() {
			list_markdown(&p, &rel, out);
		} else if p.is_file() && name.to_lowercase().ends_with(".md") {
			out.push(rel);
		}
	}
}

pub fn files_list(root: &str) -> Vec<FileEntry> {
	let mut rels = Vec::new();
	list_markdown(Path::new(root), "", &mut rels);
	let mut out = Vec::new();
	for rel in rels {
		let mtime = fs::metadata(abs_path(root, &rel))
			.and_then(|m| m.modified())
			.ok()
			.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
			.map(|d| d.as_millis() as u64)
			.unwrap_or(0);
		out.push(FileEntry { rel, mtime });
	}
	out
}

/// 根目录下 1~2 级目录（新建便签时可选的目标清单），"" 代表根目录
pub fn dirs_list(root: &str) -> Vec<String> {
	let mut out = vec![String::new()];
	walk_dirs(Path::new(root), "", &mut out, 1);
	out
}

fn walk_dirs(dir: &Path, base: &str, out: &mut Vec<String>, depth: u32) {
	let entries = match fs::read_dir(dir) {
		Ok(e) => e,
		Err(_) => return,
	};
	for e in entries.flatten() {
		let name = e.file_name().to_string_lossy().to_string();
		if name.starts_with('.') || name == ARCHIVE_DIR || !e.path().is_dir() {
			continue;
		}
		let rel = if base.is_empty() {
			name.clone()
		} else {
			format!("{}/{}", base, name)
		};
		out.push(rel.clone());
		if depth < 2 {
			walk_dirs(&e.path(), &rel, out, depth + 1);
		}
	}
}

/// 启动文件监视线程：根目录任何变更 → 防抖 300ms → 向所有窗口发 files-changed
pub fn start_watcher(app: AppHandle, root: PathBuf) {
	std::thread::spawn(move || {
		let (tx, rx) = std::sync::mpsc::channel();
		let Ok(mut watcher) = notify::recommended_watcher(tx) else {
			return;
		};
		if watcher.watch(&root, RecursiveMode::Recursive).is_err() {
			return;
		}
		loop {
			if rx.recv().is_err() {
				return;
			}
			// 防抖：编辑器保存会连续触发多条事件
			while rx.recv_timeout(std::time::Duration::from_millis(300)).is_ok() {}
			for win in app.webview_windows().values() {
				let _ = win.emit("files-changed", ());
			}
		}
	});
}
