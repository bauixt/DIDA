//! 便签文件 frontmatter 解析/改写（与 Electron 版浮窗内嵌 JS 逻辑一致）。

/// 解析结果：color/opacity 为 None 表示文件未显式设置
pub struct ParsedMemo {
	pub color: Option<String>,
	pub opacity: Option<u32>,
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
	if let Some(fm) = fm {
		for l in &fm {
			let Some((k, v)) = l.split_once(':') else { continue };
			let v = v.trim().trim_matches('"').trim_matches('\'');
			match k.trim() {
				"color" if !v.is_empty() => color = Some(v.to_string()),
				"opacity" => opacity = v.parse::<u32>().ok().map(|n| n.clamp(30, 100)),
				_ => {}
			}
		}
	}
	ParsedMemo { color, opacity, body }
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
	let (fm, body) = split_fm(raw);
	let mut others: Vec<(String, String)> = Vec::new();
	if let Some(fm) = fm {
		for l in fm.iter().skip(1) {
			if l.trim() == "---" {
				continue;
			}
			if let Some((k, v)) = l.split_once(':') {
				let k = k.trim();
				if k != "color" && k != "opacity" {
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
	if !color.is_empty() {
		out.push_str(&format!("color: {color}\n"));
	}
	out.push_str(&format!("opacity: {opacity}\n"));
	out.push_str("---\n");
	out.push_str(&body);
	out
}
