//! The paths that a notification can open in a workspace.
//!
//! They are the paths that `apps/web/public/chat-push.js` builds: a chat message, a reply in a thread, and the
//! week of a calendar event. `fixtures/client/deep-link-paths.json` holds the shared test vectors.

/// The largest safe integer of JavaScript. A sequence number is at most this value.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// True when `path` is a path that a notification can open.
pub fn is_valid(path: &str) -> bool {
	let Some(rest) = path.strip_prefix('/') else {
		return false;
	};
	let parts: Vec<&str> = rest.split('/').collect();
	match parts.as_slice() {
		["chat", room, seq] => is_room_id(room) && is_seq(seq),
		["chat", room, parent, seq] => is_room_id(room) && is_seq(parent) && is_seq(seq),
		["calendar", "week", date] => is_date(date),
		_ => false,
	}
}

/// `rm_` or `dm_`, then one or more of `A-Z a-z 0-9 _ -`.
fn is_room_id(text: &str) -> bool {
	let Some(id) = text.strip_prefix("rm_").or_else(|| text.strip_prefix("dm_")) else {
		return false;
	};
	!id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// A decimal integer from 1 to `MAX_SAFE_INTEGER`, with no leading zero.
fn is_seq(text: &str) -> bool {
	if text.is_empty() || text.len() > 16 || text.starts_with('0') || !text.bytes().all(|c| c.is_ascii_digit()) {
		return false;
	}
	text.parse::<u64>().is_ok_and(|n| (1..=MAX_SAFE_INTEGER).contains(&n))
}

/// A real date in the form `YYYY-MM-DD`.
fn is_date(text: &str) -> bool {
	let bytes = text.as_bytes();
	if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
		return false;
	}
	let number = |range: std::ops::Range<usize>| -> Option<u32> {
		let part = &text[range];
		part.bytes()
			.all(|c| c.is_ascii_digit())
			.then(|| part.parse().ok())
			.flatten()
	};
	let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else {
		return false;
	};
	let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
	let days = match month {
		1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
		4 | 6 | 9 | 11 => 30,
		2 if leap => 29,
		2 => 28,
		_ => return false,
	};
	(1..=days).contains(&day)
}
