//! The choice and the key of offline mode (`apps/client/README.md` › Offline mode).
//!
//! The core keeps one state for each workspace: `off`, `on` or `closing`. In the states `on` and `closing` it
//! keeps one principal and a random key that encrypts each saved record of the web app. The web app reads the
//! state with `offline.get()` and changes it with `offline.set()`.
//!
//! - One workspace has at most one principal. A different principal gets a new key, so the records of the first
//!   person are not readable.
//! - The key has an end, `until`. The core cuts a value that is more than 30 days ahead. After the end, the
//!   core deletes the key and the state is `off`.
//! - The core keeps the highest time that it saw, also in the file. A clock that goes back does not move an end.
//!
//! The functions take the time as an argument, so the tests control the clock. Each change returns `true` when
//! the caller must save the file.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::Path;

use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::bridge::{BridgeError, Caller, Platform, authorize_bridge};
use crate::store::{Store, Workspace};

/// The core cuts an end that is more than this far ahead of the highest time that it saw.
pub const MAX_UNTIL_AHEAD_MS: u64 = 30 * 24 * 60 * 60 * 1000;

/// The version of the file. A file with a different version reads as empty.
pub const OFFLINE_FILE_VERSION: u32 = 1;

/// The longest principal id that the core accepts.
const MAX_PRINCIPAL_LEN: usize = 128;

/// The state that `offline.set()` asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OfflineTarget {
	On,
	Closing,
	Off,
}

/// The answer of `offline.get()` and `offline.set()`. `fixtures/client/native-offline.json` has its shapes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum OfflineAnswer {
	Off,
	On {
		#[serde(rename = "principalId")]
		principal_id: String,
		key: String,
	},
	Closing {
		#[serde(rename = "principalId")]
		principal_id: String,
		key: String,
	},
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum OfflineError {
	#[error("The principal id is not valid.")]
	Principal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum EntryState {
	On,
	Closing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
	principal_id: String,
	state: EntryState,
	key: String,
	until_ms: u64,
}

#[derive(Serialize, Deserialize)]
struct File {
	v: u32,
	high_ms: u64,
	entries: BTreeMap<String, Entry>,
}

/// The offline state of each workspace, by the id of the workspace in the store.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct OfflineStore {
	high_ms: u64,
	entries: BTreeMap<String, Entry>,
}

impl OfflineStore {
	/// Reads the file. A missing, damaged or unknown file reads as empty: each workspace is `off`, and each key is
	/// gone. The saved records of the web app are then not readable, which is the safe result.
	pub fn load(path: &Path) -> Self {
		let Ok(text) = fs::read(path) else {
			return Self::default();
		};
		let Ok(file) = serde_json::from_slice::<File>(&text) else {
			return Self::default();
		};
		if file.v != OFFLINE_FILE_VERSION {
			return Self::default();
		}
		let entries = file
			.entries
			.into_iter()
			.filter(|(_, entry)| valid_principal(&entry.principal_id) && decode_key(&entry.key).is_some())
			.collect();
		Self {
			high_ms: file.high_ms,
			entries,
		}
	}

	/// Writes the file to a temporary file, then renames it, so a crash leaves the old or the new file. On Unix,
	/// only the user of the app can read the file.
	pub fn save(&self, path: &Path) -> std::io::Result<()> {
		let file = File {
			v: OFFLINE_FILE_VERSION,
			high_ms: self.high_ms,
			entries: self.entries.clone(),
		};
		let text = serde_json::to_vec_pretty(&file).map_err(std::io::Error::other)?;
		if let Some(parent) = path.parent() {
			fs::create_dir_all(parent)?;
		}
		let temporary = path.with_extension("json.tmp");
		{
			let mut options = fs::OpenOptions::new();
			options.write(true).create(true).truncate(true);
			#[cfg(unix)]
			{
				use std::os::unix::fs::OpenOptionsExt as _;
				options.mode(0o600);
			}
			let mut out = options.open(&temporary)?;
			out.write_all(&text)?;
			out.sync_all()?;
		}
		fs::rename(&temporary, path)
	}

	/// Moves the highest time to `now_ms` when it is later, and deletes each entry whose end is not after the
	/// highest time. Returns `true` when the caller must save the file.
	pub fn tick(&mut self, now_ms: u64) -> bool {
		let mut changed = false;
		if now_ms > self.high_ms {
			self.high_ms = now_ms;
			changed = true;
		}
		let high = self.high_ms;
		let before = self.entries.len();
		self.entries.retain(|_, entry| entry.until_ms > high);
		changed || self.entries.len() != before
	}

	/// The answer of `offline.get()` for a workspace.
	pub fn get(&mut self, workspace_id: &str, now_ms: u64) -> (OfflineAnswer, bool) {
		let changed = self.tick(now_ms);
		(self.answer(workspace_id), changed)
	}

	/// `offline.set()` for a workspace.
	///
	/// - `off` deletes the principal and the key, for each principal.
	/// - `on` keeps the key of the same principal, and makes a new key for a different principal or for none.
	/// - `closing` keeps the key of the same principal. For a different principal or for none, there is no key to
	///   keep, so the state becomes `off`.
	/// - The end is cut to 30 days after the highest time. An end that is not after the highest time gives `off`.
	pub fn set(
		&mut self,
		workspace_id: &str,
		principal_id: &str,
		target: OfflineTarget,
		until_ms: u64,
		now_ms: u64,
	) -> Result<(OfflineAnswer, bool), OfflineError> {
		if !valid_principal(principal_id) {
			return Err(OfflineError::Principal);
		}
		let mut changed = self.tick(now_ms);
		let until_ms = until_ms.min(self.high_ms.saturating_add(MAX_UNTIL_AHEAD_MS));
		let same = self
			.entries
			.get(workspace_id)
			.filter(|entry| entry.principal_id == principal_id)
			.cloned();
		let next = match (target, same) {
			(OfflineTarget::Off, _) => None,
			_ if until_ms <= self.high_ms => None,
			(OfflineTarget::On, Some(entry)) => Some(Entry {
				state: EntryState::On,
				until_ms,
				..entry
			}),
			(OfflineTarget::On, None) => Some(Entry {
				principal_id: principal_id.to_owned(),
				state: EntryState::On,
				key: new_key(),
				until_ms,
			}),
			(OfflineTarget::Closing, Some(entry)) => Some(Entry {
				state: EntryState::Closing,
				until_ms,
				..entry
			}),
			(OfflineTarget::Closing, None) => None,
		};
		let before = self.entries.get(workspace_id).cloned();
		match next {
			Some(entry) => {
				self.entries.insert(workspace_id.to_owned(), entry);
			}
			None => {
				self.entries.remove(workspace_id);
			}
		}
		changed |= self.entries.get(workspace_id) != before.as_ref();
		Ok((self.answer(workspace_id), changed))
	}

	/// Deletes the state and the key of a removed workspace. Returns `true` when the caller must save the file.
	pub fn forget(&mut self, workspace_id: &str) -> bool {
		self.entries.remove(workspace_id).is_some()
	}

	/// Deletes each entry of a workspace that the store does not have, for example after a removal that did not
	/// save this file. Returns `true` when the caller must save the file.
	pub fn retain_known(&mut self, store: &Store) -> bool {
		let before = self.entries.len();
		self.entries
			.retain(|id, _| store.workspaces().iter().any(|workspace| &workspace.id == id));
		self.entries.len() != before
	}

	fn answer(&self, workspace_id: &str) -> OfflineAnswer {
		match self.entries.get(workspace_id) {
			None => OfflineAnswer::Off,
			Some(entry) => {
				let principal_id = entry.principal_id.clone();
				let key = entry.key.clone();
				match entry.state {
					EntryState::On => OfflineAnswer::On { principal_id, key },
					EntryState::Closing => OfflineAnswer::Closing { principal_id, key },
				}
			}
		}
	}
}

/// Finds the workspace of an offline command, or refuses it. The rules of `authorize_bridge` apply, and both
/// commands refuse a locked app: a page that starts while the app is locked reads no saved data.
pub fn authorize_offline<'s>(
	store: &'s Store,
	platform: Platform,
	caller: Caller<'_>,
	locked: bool,
) -> Result<&'s Workspace, BridgeError> {
	let workspace = authorize_bridge(store, platform, caller)?;
	if locked {
		return Err(BridgeError::Locked);
	}
	Ok(workspace)
}

/// True for 1 to 128 characters of letters, digits, "_" and "-".
fn valid_principal(principal_id: &str) -> bool {
	!principal_id.is_empty()
		&& principal_id.len() <= MAX_PRINCIPAL_LEN
		&& principal_id
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// 32 random bytes in standard base64.
///
/// # Panics
/// When the system has no random source. The app cannot make a safe key without one.
fn new_key() -> String {
	let mut bytes = [0u8; 32];
	getrandom::fill(&mut bytes).expect("the system random source failed");
	base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn decode_key(key: &str) -> Option<[u8; 32]> {
	base64::engine::general_purpose::STANDARD
		.decode(key)
		.ok()?
		.try_into()
		.ok()
}
