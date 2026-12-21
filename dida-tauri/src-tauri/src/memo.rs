//! 便签文件 frontmatter 解析/改写（与 Electron 版浮窗内嵌 JS 逻辑一致）。

/// 解析结果：各字段为 None 表示文件未显式设置
pub struct ParsedMemo {
	pub color: Option<String>,
	pub opacity: Option<u32>,
	/// 创建时间（只读，首次打开时回填文件创建时间）
	pub created: Option<String>,
	/// 计划完成日期 YYYY-MM-DD（无则日历不显示）
	pub due: Option<String>,
	/// 时间段 HH:mm-HH:mm（可选，依附 due）
	pub time: Option<String>,
	/// 任务状态：未开始/进行中/已完成/已放弃（中文值）
	pub status: Option<String>,
	pub body: String,
}

/// 前置的 frontmatter 行（含两行 ---）与正文
fn split_fm(raw: &str) -> (Option<Vec<String>>, String) {
	let norm = raw.replace("\r\n", "\n");
	let lines: Vec<&str> = norm.split('\n').collect();
	if lines.first().map(|l| l.trim() == "---").unwrap_or(false) {
		if let Some(i) = lines.iter().skip(1).position(|l| l.trim() == "---") {
			let end = i + 1; // 闭 --- 的下标
			let fm = lines[..=end].iter().map(|s| s.to_string()).collect();
			let body = lines[end + 1..].join("\n");
			return (Some(fm), body);
		}
	}
	(None, norm)
}

pub fn parse(raw: &str) -> ParsedMemo {
	let (fm, body) = split_fm(raw);
	let mut color = None;
	let mut opacity = None;
	let mut created = None;
	let mut due = None;
	let mut time = None;
	let mut status = None;
	if let Some(fm) = fm {
		for l in &fm {
			let Some((k, v)) = l.split_once(':') else { continue };
			let v = v.trim().trim_matches('"').trim_matches('\'');
			match k.trim() {
				"color" if !v.is_empty() => color = Some(v.to_string()),
				"opacity" => opacity = v.parse::<u32>().ok().map(|n| n.clamp(30, 100)),
				"created" if !v.is_empty() => created = Some(v.to_string()),
				"due" if !v.is_empty() => due = Some(v.to_string()),
				"time" if !v.is_empty() => time = Some(v.to_string()),
				"status" if !v.is_empty() => status = Some(v.to_string()),
				_ => {}
			}
		}
	}
	ParsedMemo { color, opacity, created, due, time, status, body }
}

/// 保持 frontmatter 原样，替换正文
pub fn replace_body(raw: &str, body: &str) -> String {
	let (fm, _) = split_fm(raw);
	match fm {
		Some(fm) => format!("{}\n{}", fm.join("\n"), body),
		None => body.to_string(),
	}
}

/// 设置 frontmatter 的 color/opacity（保留其他键与正文）
pub fn set_look(raw: &str, color: &str, opacity: u32) -> String {
	let m = parse(raw);
	rebuild(
		raw,
		color,
		opacity,
		m.created.as_deref().unwrap_or(""),
		m.due.as_deref().unwrap_or(""),
		m.time.as_deref().unwrap_or(""),
		m.status.as_deref().unwrap_or(""),
	)
}

/// 设置便签任务属性（created/due/time/status），保留 color/opacity 与未知键；空串清除对应键。
pub fn set_meta(raw: &str, created: &str, due: &str, time: &str, status: &str) -> String {
	let m = parse(raw);
	rebuild(
		raw,
		m.color.as_deref().unwrap_or(""),
		m.opacity.unwrap_or(80),
		created,
		due,
		time,
		status,
	)
}

/// 统一重写 frontmatter：保留未知键，按参数重设已知键（空串 = 删除该键）。
fn rebuild(
	raw: &str,
	color: &str,
	opacity: u32,
	created: &str,
	due: &str,
	time: &str,
	status: &str,
) -> String {
	let (fm, body) = split_fm(raw);
	let mut others: Vec<(String, String)> = Vec::new();
	if let Some(fm) = fm {
		for l in fm.iter().skip(1) {
			if l.trim() == "---" {
				continue;
			}
			if let Some((k, v)) = l.split_once(':') {
				let k = k.trim();
				if !matches!(k, "color" | "opacity" | "created" | "due" | "time" | "status") {
					others.push((k.to_string(), v.trim().to_string()));
				}
			}
		}
	}
	let mut out = String::from("---\n");
	for (k, v) in &others {
		if !v.is_empty() {
			out.push_str(&format!("{k}: {v}\n"));
		}
	}
	if !created.is_empty() {
		out.push_str(&format!("created: {created}\n"));
	}
	if !due.is_empty() {
		out.push_str(&format!("due: {due}\n"));
	}
	if !time.is_empty() {
		out.push_str(&format!("time: {time}\n"));
	}
	if !status.is_empty() {
		out.push_str(&format!("status: {status}\n"));
	}
	if !color.is_empty() {
		out.push_str(&format!("color: {color}\n"));
	}
	out.push_str(&format!("opacity: {opacity}\n"));
	out.push_str("---\n");
	out.push_str(&body);
	out
}
