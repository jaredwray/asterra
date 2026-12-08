//! The workspace rail (`apps/client/README.md` › The bridge, F17). The web app of each workspace draws a list of
//! the saved workspaces, and a click shows a different workspace.
//!
//! A workspace page is not trusted with the other workspaces. So an entry holds only an opaque key, the nickname,
//! `current` and an unread dot. It holds no hostname, no origin and no id of the store. A key is random, it is
//! valid only for the page that got it, and it stops when the app stops.

use std::collections::HashMap;

use serde::Serialize;

use crate::badge::Badges;
use crate::bridge::{BridgeError, Platform};
use crate::random::random_hex;
use crate::store::{Store, Workspace};

/// The number of switches that a workspace page can make at once.
pub const SWITCH_BURST: u32 = 5;
/// After the burst, one more switch each this many milliseconds.
pub const SWITCH_REFILL_MS: u64 = 1_000;

/// One entry of the answer of `workspaces()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RailEntry {
	pub key: String,
	/// The nickname, or `None`. Never the hostname.
	pub name: Option<String>,
	/// True for the workspace of the caller.
	pub current: bool,
	/// True when the workspace has an unread count above 0.
	pub unread: bool,
}

/// The answer of `workspaces()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RailList {
	pub workspaces: Vec<RailEntry>,
}

/// A call of `switchWorkspace(key)`.
#[derive(Debug, Clone, Copy)]
pub struct SwitchRequest<'a> {
	pub key: &'a str,
	pub platform: Platform,
	pub locked: bool,
	/// True when the window of the caller has the focus. No webview gives a user gesture bit.
	pub window_focused: bool,
	/// Milliseconds on a clock that does not go back. The rate limit reads it.
	pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwitchDecision {
	/// The key is the key of the caller. Nothing changes.
	Stay,
	/// Show the window of this workspace.
	Switch { workspace_id: String },
}

#[derive(Debug)]
struct Bucket {
	tokens: u32,
	updated_ms: u64,
}

/// The keys and the rate limits of the rail.
#[derive(Debug, Default)]
pub struct Rail {
	/// (caller id, target id) -> key.
	keys: HashMap<(String, String), String>,
	buckets: HashMap<String, Bucket>,
}

impl Rail {
	pub fn new() -> Self {
		Self::default()
	}

	/// The rail of a workspace page, in the order of the store.
	pub fn list(
		&mut self,
		store: &Store,
		badges: &Badges,
		caller: &Workspace,
		platform: Platform,
		locked: bool,
	) -> Result<RailList, BridgeError> {
		if platform == Platform::Mobile {
			return Err(BridgeError::Unsupported);
		}
		if locked {
			return Err(BridgeError::Locked);
		}
		let workspaces = store
			.workspaces()
			.iter()
			.map(|workspace| RailEntry {
				key: self.key(&caller.id, &workspace.id),
				name: workspace.nickname.clone(),
				current: workspace.id == caller.id,
				unread: badges.unread(&workspace.id),
			})
			.collect();
		Ok(RailList { workspaces })
	}

	/// Decides a switch. The checks run in this order: the platform, the lock, the focus, the rate limit, the key.
	pub fn switch(
		&mut self,
		store: &Store,
		caller: &Workspace,
		request: SwitchRequest<'_>,
	) -> Result<SwitchDecision, BridgeError> {
		if request.platform == Platform::Mobile {
			return Err(BridgeError::Unsupported);
		}
		if request.locked {
			return Err(BridgeError::Locked);
		}
		if !request.window_focused {
			return Err(BridgeError::NotFocused);
		}
		self.take_token(&caller.id, request.now_ms)?;
		let target = self
			.keys
			.iter()
			.find(|((owner, _), key)| owner == &caller.id && key.as_str() == request.key)
			.map(|((_, target), _)| target.clone())
			.filter(|target| store.by_id(target).is_some())
			.ok_or(BridgeError::UnknownTarget)?;
		if target == caller.id {
			return Ok(SwitchDecision::Stay);
		}
		Ok(SwitchDecision::Switch { workspace_id: target })
	}

	/// Forgets a removed workspace: its keys as a caller and as a target, and its rate limit.
	pub fn forget(&mut self, workspace_id: &str) {
		self.keys
			.retain(|(owner, target), _| owner != workspace_id && target != workspace_id);
		self.buckets.remove(workspace_id);
	}

	fn key(&mut self, caller_id: &str, target_id: &str) -> String {
		if let Some(key) = self.keys.get(&(caller_id.to_owned(), target_id.to_owned())) {
			return key.clone();
		}
		let mut key = random_hex(8);
		while self.keys.values().any(|old| old == &key) {
			key = random_hex(8);
		}
		self.keys
			.insert((caller_id.to_owned(), target_id.to_owned()), key.clone());
		key
	}

	fn take_token(&mut self, caller_id: &str, now_ms: u64) -> Result<(), BridgeError> {
		let bucket = self.buckets.entry(caller_id.to_owned()).or_insert(Bucket {
			tokens: SWITCH_BURST,
			updated_ms: now_ms,
		});
		let refill = now_ms.saturating_sub(bucket.updated_ms) / SWITCH_REFILL_MS;
		if refill > 0 {
			bucket.tokens = SWITCH_BURST.min(bucket.tokens.saturating_add(u32::try_from(refill).unwrap_or(u32::MAX)));
			bucket.updated_ms += refill * SWITCH_REFILL_MS;
		}
		if bucket.tokens == 0 {
			return Err(BridgeError::RateLimited);
		}
		bucket.tokens -= 1;
		Ok(())
	}
}
