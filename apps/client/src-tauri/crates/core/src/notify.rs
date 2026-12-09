//! The limits of the bridge command `notify`.
//!
//! - The title always starts with the nickname or the hostname of the workspace. Thus one workspace cannot
//!   show a notification that looks like a different workspace.
//! - The title and the body have a length limit, and the core removes control characters.
//! - Each workspace has its own rate limit (a token bucket), and a tag shows one time in 60 minutes.
//! - `path` must be a deep link path ([`crate::deeplink`]).
//! - While the app is locked, the notification shows only "<name>: New notification".

use std::collections::{HashMap, VecDeque};

use serde::{Deserialize, Serialize};

use crate::deeplink;

pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_BODY_CHARS: usize = 200;
pub const MAX_TAG_CHARS: usize = 128;
/// The largest burst of notifications from one workspace.
pub const BURST: u32 = 10;
/// One new token each 6 seconds.
pub const REFILL_MS: u64 = 6_000;
/// A tag shows one time in this period. A second delivery of the same message does not show again.
pub const TAG_WINDOW_MS: u64 = 60 * 60_000;
const RECENT_TAGS: usize = 64;
const CLICK_TARGETS: usize = 256;

/// The arguments of `notify`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NotifyInput {
	pub tag: String,
	pub title: String,
	#[serde(default)]
	pub body: String,
	pub path: String,
}

/// The decision for one call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum NotifyDecision {
	Show {
		id: i32,
		title: String,
		body: String,
		path: String,
	},
	Duplicate,
	RateLimited,
	Invalid {
		reason: &'static str,
	},
}

#[derive(Debug, Clone)]
struct Bucket {
	tokens: u32,
	updated_ms: u64,
}

/// The state of `notify` for each workspace.
#[derive(Debug, Default)]
pub struct Notifier {
	buckets: HashMap<String, Bucket>,
	recent: HashMap<String, VecDeque<(String, u64)>>,
	targets: VecDeque<(i32, String, String)>,
}

impl Notifier {
	pub fn new() -> Self {
		Self::default()
	}

	/// Decides if a notification shows, and with which text.
	pub fn decide(
		&mut self,
		workspace_id: &str,
		display_name: &str,
		input: &NotifyInput,
		locked: bool,
		now_ms: u64,
	) -> NotifyDecision {
		let tag_chars = input.tag.chars().count();
		if tag_chars == 0 || tag_chars > MAX_TAG_CHARS || input.tag.chars().any(char::is_control) {
			return NotifyDecision::Invalid { reason: "tag" };
		}
		if !deeplink::is_valid(&input.path) {
			return NotifyDecision::Invalid { reason: "path" };
		}
		let title = clean(&input.title, MAX_TITLE_CHARS);
		if title.is_empty() {
			return NotifyDecision::Invalid { reason: "title" };
		}
		let recent = self.recent.entry(workspace_id.to_owned()).or_default();
		recent.retain(|(_, at)| now_ms.saturating_sub(*at) < TAG_WINDOW_MS);
		if recent.iter().any(|(tag, _)| tag == &input.tag) {
			return NotifyDecision::Duplicate;
		}
		let bucket = self.buckets.entry(workspace_id.to_owned()).or_insert(Bucket {
			tokens: BURST,
			updated_ms: now_ms,
		});
		let refill = now_ms.saturating_sub(bucket.updated_ms) / REFILL_MS;
		if refill > 0 {
			bucket.tokens = BURST.min(bucket.tokens.saturating_add(u32::try_from(refill).unwrap_or(u32::MAX)));
			bucket.updated_ms += refill * REFILL_MS;
		}
		if bucket.tokens == 0 {
			return NotifyDecision::RateLimited;
		}
		bucket.tokens -= 1;
		if recent.len() == RECENT_TAGS {
			recent.pop_front();
		}
		recent.push_back((input.tag.clone(), now_ms));

		let name = clean(display_name, MAX_TITLE_CHARS);
		let (title, body) = if locked {
			(format!("{name}: New notification"), String::new())
		} else {
			(format!("{name}: {title}"), clean(&input.body, MAX_BODY_CHARS))
		};
		let id = notification_id(workspace_id, &input.tag);
		self.targets.retain(|(old, _, _)| *old != id);
		if self.targets.len() == CLICK_TARGETS {
			self.targets.pop_front();
		}
		self.targets
			.push_back((id, workspace_id.to_owned(), input.path.clone()));
		NotifyDecision::Show {
			id,
			title,
			body,
			path: input.path.clone(),
		}
	}

	/// The workspace and the path of a notification that the person clicked.
	pub fn target(&self, id: i32) -> Option<(&str, &str)> {
		self.targets
			.iter()
			.find(|(t, _, _)| *t == id)
			.map(|(_, ws, path)| (ws.as_str(), path.as_str()))
	}

	/// Forgets the state of a removed workspace.
	pub fn forget(&mut self, workspace_id: &str) {
		self.buckets.remove(workspace_id);
		self.recent.remove(workspace_id);
		self.targets.retain(|(_, ws, _)| ws != workspace_id);
	}
}

/// Removes control characters, joins white space, and cuts the text to `max` characters with "…".
fn clean(text: &str, max: usize) -> String {
	let joined = text
		.split(|c: char| c.is_whitespace() || c.is_control())
		.filter(|part| !part.is_empty())
		.collect::<Vec<_>>()
		.join(" ");
	if joined.chars().count() <= max {
		return joined;
	}
	let mut cut: String = joined.chars().take(max - 1).collect();
	cut.push('…');
	cut
}

/// A stable positive id for a workspace and a tag (FNV-1a), so a second delivery replaces the first.
fn notification_id(workspace_id: &str, tag: &str) -> i32 {
	let mut hash: u32 = 0x811c_9dc5;
	for byte in workspace_id.bytes().chain([0]).chain(tag.bytes()) {
		hash ^= u32::from(byte);
		hash = hash.wrapping_mul(0x0100_0193);
	}
	i32::try_from(hash & 0x7fff_ffff).expect("the mask keeps the value in range")
}
