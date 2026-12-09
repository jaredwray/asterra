//! The list of workspaces and the settings of the app, in `workspaces.json` in the app data directory.
//!
//! The file holds no session, no token and no password. The webview data store of each workspace keeps its
//! own session cookie.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use url::Url;

use crate::origin::Origin;
use crate::random::{is_lower_hex, random_16, random_hex, to_hex};
use crate::update::{BUCKETS, Channel, Later, UpdatePrefs, random_bucket};
use crate::well_known::Verified;

/// The version of the file format.
pub const STORE_VERSION: u32 = 1;
/// The most workspaces that the app saves.
pub const MAX_WORKSPACES: usize = 32;
/// The longest nickname, in characters.
pub const MAX_NICKNAME_CHARS: usize = 40;
/// The prefix of the label of a workspace webview.
pub const LABEL_PREFIX: &str = "ws-";

/// One saved workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workspace {
	/// 16 lowercase hex characters. The label of its webview is `ws-<id>`.
	pub id: String,
	pub origin: Origin,
	pub nickname: Option<String>,
	/// 32 lowercase hex characters. The `device_id` of the socket push transport of this workspace.
	pub device_id: String,
	/// 32 lowercase hex characters: the id of the webview data store on macOS and Windows.
	pub profile: String,
	/// Milliseconds since the Unix epoch.
	pub added_at: u64,
}

impl Workspace {
	/// The label of the webview of this workspace.
	pub fn label(&self) -> String {
		format!("{LABEL_PREFIX}{}", self.id)
	}

	/// The nickname, or the hostname when there is no nickname.
	pub fn display_name(&self) -> &str {
		self.nickname.as_deref().unwrap_or(self.origin.host())
	}

	/// The id of the webview data store, as 16 bytes.
	pub fn profile_bytes(&self) -> [u8; 16] {
		let mut bytes = [0u8; 16];
		if let Some(decoded) = crate::random::from_hex(&self.profile) {
			bytes.copy_from_slice(&decoded[..16]);
		}
		bytes
	}

	fn is_well_formed(&self) -> bool {
		is_lower_hex(&self.id, 16) && is_lower_hex(&self.device_id, 32) && is_lower_hex(&self.profile, 32)
	}
}

/// The settings of the app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
	pub lock_enabled: bool,
	/// The time in the background after which the app locks again.
	pub lock_after_secs: u64,
	pub close_to_tray: bool,
}

impl Default for Settings {
	fn default() -> Self {
		Self {
			lock_enabled: false,
			lock_after_secs: 300,
			close_to_tray: true,
		}
	}
}

/// The values that the person can set for the lock timeout.
pub const LOCK_AFTER_CHOICES: [u64; 5] = [0, 60, 300, 900, 3600];

/// The errors of the store. The shell shows the message.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
	#[error("This workspace is already in the list.")]
	Duplicate,
	#[error("Confirm the hostname before you add the workspace.")]
	NotConfirmed,
	#[error("The list is full. Remove a workspace first.")]
	Full,
	#[error("Enter a nickname of 1 to 40 characters, or leave it empty.")]
	Nickname,
	#[error("The new order must hold each workspace one time.")]
	Order,
	#[error("This workspace is not in the list.")]
	NotFound,
	#[error("This lock timeout is not one of the choices.")]
	LockAfter,
	#[error("The saved list has an unknown format. The app does not change it.")]
	Version,
	#[error("The saved list is not valid. The app does not change it.")]
	Corrupt,
	#[error("The app cannot read or write the saved list.")]
	Io(#[from] io::Error),
}

#[derive(Serialize, Deserialize)]
struct File {
	v: u32,
	workspaces: Vec<Workspace>,
	#[serde(default)]
	settings: Settings,
	#[serde(default)]
	update: UpdatePrefs,
}

/// The list in memory. The order of `workspaces` is the display order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Store {
	workspaces: Vec<Workspace>,
	settings: Settings,
	update: UpdatePrefs,
}

impl Store {
	/// Reads the file. A missing file gives an empty store. A file with a different version gives
	/// [`StoreError::Version`]. A file with an entry that is not valid, with a duplicate entry or with too many
	/// entries gives [`StoreError::Corrupt`]. After an error, the caller must not save over the file: a save
	/// deletes each entry that the store did not read.
	///
	/// A release build passes `allow_local_http = false`, and then the store drops a local origin. This is
	/// the only entry that it drops: a release build never uses `http://localhost`.
	pub fn load(path: &Path, allow_local_http: bool) -> Result<Self, StoreError> {
		let text = match fs::read(path) {
			Ok(text) => text,
			Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
			Err(error) => return Err(error.into()),
		};
		let version: serde_json::Value = serde_json::from_slice(&text).map_err(|_| StoreError::Corrupt)?;
		if version.get("v").and_then(serde_json::Value::as_u64) != Some(u64::from(STORE_VERSION)) {
			return Err(StoreError::Version);
		}
		let file: File = serde_json::from_slice(&text).map_err(|_| StoreError::Corrupt)?;
		let mut update = file.update;
		// A bucket out of range gets a new one at the next start. It is not a reason to refuse the file.
		if update.bucket.is_some_and(|bucket| bucket >= BUCKETS) {
			update.bucket = None;
		}
		let mut store = Self {
			workspaces: Vec::new(),
			settings: file.settings,
			update,
		};
		for workspace in file.workspaces {
			let duplicate = store
				.workspaces
				.iter()
				.any(|w| w.id == workspace.id || w.origin == workspace.origin);
			if !workspace.is_well_formed() || duplicate {
				return Err(StoreError::Corrupt);
			}
			if workspace.origin.is_local() && !allow_local_http {
				continue;
			}
			if store.workspaces.len() == MAX_WORKSPACES {
				return Err(StoreError::Corrupt);
			}
			store.workspaces.push(workspace);
		}
		Ok(store)
	}

	/// Writes the file to a temporary file, then renames it, so a crash leaves the old or the new file.
	pub fn save(&self, path: &Path) -> Result<(), StoreError> {
		let file = File {
			v: STORE_VERSION,
			workspaces: self.workspaces.clone(),
			settings: self.settings.clone(),
			update: self.update.clone(),
		};
		let text = serde_json::to_vec_pretty(&file).map_err(|_| StoreError::Corrupt)?;
		if let Some(parent) = path.parent() {
			fs::create_dir_all(parent)?;
		}
		let temporary = path.with_extension("json.tmp");
		{
			let mut out = fs::File::create(&temporary)?;
			out.write_all(&text)?;
			out.sync_all()?;
		}
		fs::rename(&temporary, path)?;
		Ok(())
	}

	pub fn workspaces(&self) -> &[Workspace] {
		&self.workspaces
	}

	pub fn settings(&self) -> &Settings {
		&self.settings
	}

	/// Saves a checked host. When the final hostname is not the typed hostname, `confirmed_host` must be the
	/// final hostname.
	pub fn add(
		&mut self,
		verified: &Verified,
		confirmed_host: Option<&str>,
		now_ms: u64,
	) -> Result<&Workspace, StoreError> {
		if verified.needs_confirm && confirmed_host != Some(verified.final_host.as_str()) {
			return Err(StoreError::NotConfirmed);
		}
		if self.workspaces.iter().any(|w| w.origin == verified.origin) {
			return Err(StoreError::Duplicate);
		}
		if self.workspaces.len() >= MAX_WORKSPACES {
			return Err(StoreError::Full);
		}
		let mut id = random_hex(8);
		while self.workspaces.iter().any(|w| w.id == id) {
			id = random_hex(8);
		}
		self.workspaces.push(Workspace {
			id,
			origin: verified.origin.clone(),
			nickname: None,
			device_id: random_hex(16),
			profile: to_hex(&random_16()),
			added_at: now_ms,
		});
		Ok(self.workspaces.last().expect("the list has the new workspace"))
	}

	/// Removes a workspace and returns it, so the caller can delete its data.
	pub fn remove(&mut self, id: &str) -> Result<Workspace, StoreError> {
		let index = self
			.workspaces
			.iter()
			.position(|w| w.id == id)
			.ok_or(StoreError::NotFound)?;
		Ok(self.workspaces.remove(index))
	}

	/// Sets or clears the nickname. The nickname is trimmed, 1 to 40 characters, with no control character.
	pub fn rename(&mut self, id: &str, nickname: Option<&str>) -> Result<&Workspace, StoreError> {
		let nickname = match nickname.map(str::trim) {
			None | Some("") => None,
			Some(text) => {
				if text.chars().count() > MAX_NICKNAME_CHARS || text.chars().any(char::is_control) {
					return Err(StoreError::Nickname);
				}
				Some(text.to_owned())
			}
		};
		let workspace = self
			.workspaces
			.iter_mut()
			.find(|w| w.id == id)
			.ok_or(StoreError::NotFound)?;
		workspace.nickname = nickname;
		Ok(workspace)
	}

	/// Sets the display order. `ids` must hold each workspace exactly one time.
	pub fn reorder(&mut self, ids: &[String]) -> Result<(), StoreError> {
		if ids.len() != self.workspaces.len() {
			return Err(StoreError::Order);
		}
		let mut ordered = Vec::with_capacity(ids.len());
		for id in ids {
			let workspace = self.workspaces.iter().find(|w| &w.id == id).ok_or(StoreError::Order)?;
			if ordered.iter().any(|w: &Workspace| w.id == workspace.id) {
				return Err(StoreError::Order);
			}
			ordered.push(workspace.clone());
		}
		self.workspaces = ordered;
		Ok(())
	}

	/// Changes the settings. A lock timeout must be one of [`LOCK_AFTER_CHOICES`].
	pub fn set_settings(&mut self, settings: Settings) -> Result<(), StoreError> {
		if !LOCK_AFTER_CHOICES.contains(&settings.lock_after_secs) {
			return Err(StoreError::LockAfter);
		}
		self.settings = settings;
		Ok(())
	}

	pub fn update_prefs(&self) -> &UpdatePrefs {
		&self.update
	}

	/// Sets the automatic checks and the channel. A change of channel clears "Later".
	pub fn set_update_choice(&mut self, check: bool, channel: Channel) {
		if self.update.channel != channel {
			self.update.later = None;
		}
		self.update.check = check;
		self.update.channel = channel;
	}

	/// The update bucket. The first call picks a random bucket, and then `true` tells the caller to save.
	pub fn ensure_update_bucket(&mut self) -> (u8, bool) {
		match self.update.bucket {
			Some(bucket) => (bucket, false),
			None => {
				let bucket = random_bucket();
				self.update.bucket = Some(bucket);
				(bucket, true)
			}
		}
	}

	/// Sets or clears "Later".
	pub fn set_update_later(&mut self, later: Option<Later>) {
		self.update.later = later;
	}

	pub fn by_id(&self, id: &str) -> Option<&Workspace> {
		self.workspaces.iter().find(|w| w.id == id)
	}

	/// The workspace of a webview label `ws-<id>`.
	pub fn by_label(&self, label: &str) -> Option<&Workspace> {
		self.by_id(label.strip_prefix(LABEL_PREFIX)?)
	}

	/// The workspace whose origin is exactly the origin of `url`.
	pub fn by_origin(&self, url: &Url) -> Option<&Workspace> {
		self.workspaces.iter().find(|w| w.origin.matches(url))
	}
}
