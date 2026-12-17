//! The rules of the app update: the endpoint, the check of an offer, the schedule, "Later" and the install gate.
//!
//! The Tauri updater downloads the file and verifies its minisign signature with the public key of the build. The
//! rules here run before that. They refuse an offer that the website must never send: a lower version, a
//! prerelease on the stable channel, a file on a different host or path, release notes that are not the GitHub
//! release (or, for a preview build, the commits of the build), or a signature for a different file or a
//! different version. So a changed manifest cannot send a correctly signed old file as a new version.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use url::Url;

/// The first check after the app starts.
pub const FIRST_CHECK_DELAY_MS: u64 = 30_000;
/// The time between two checks.
pub const CHECK_INTERVAL_MS: u64 = 24 * 60 * 60 * 1000;
/// The time before the next check after one check failed. Each more failure doubles the time.
pub const RETRY_FIRST_MS: u64 = 15 * 60 * 1000;
/// "Later" hides the notice of one version for this time.
pub const LATER_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// The number of update buckets. A release in rollout goes to the buckets below its rollout percent.
pub const BUCKETS: u8 = 100;
/// The GitHub Releases of the app. The notes of an offer must be the release of its version here.
pub const RELEASES_URL: &str = "https://github.com/jaredwray/asterra/releases/tag/client-v";
/// The commits of the repository. A preview build has no GitHub Release, so its notes can be the commits of the
/// build here: this text, then the 40 hex digits of the commit.
pub const COMMITS_URL: &str = "https://github.com/jaredwray/asterra/commits/";

/// The update channel.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
	#[default]
	Stable,
	Preview,
}

impl Channel {
	pub fn as_str(self) -> &'static str {
		match self {
			Channel::Stable => "stable",
			Channel::Preview => "preview",
		}
	}
}

/// A semantic version with no build part.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
	core: [u64; 3],
	pre: Vec<String>,
}

impl Version {
	/// Parses `MAJOR.MINOR.PATCH` with an optional `-prerelease`. It returns None for any other text.
	pub fn parse(text: &str) -> Option<Self> {
		let (core, pre) = match text.split_once('-') {
			Some((core, pre)) => (core, Some(pre)),
			None => (text, None),
		};
		let mut numbers = [0u64; 3];
		let mut parts = core.split('.');
		for number in &mut numbers {
			*number = numeric(parts.next()?)?;
		}
		if parts.next().is_some() {
			return None;
		}
		let pre = match pre {
			None => Vec::new(),
			Some(pre) => {
				let identifiers: Vec<String> = pre.split('.').map(str::to_owned).collect();
				let valid = identifiers.iter().all(|id| {
					!id.is_empty()
						&& id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
						&& !(id.len() > 1 && id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit()))
				});
				if !valid {
					return None;
				}
				identifiers
			}
		};
		Some(Self { core: numbers, pre })
	}

	pub fn is_prerelease(&self) -> bool {
		!self.pre.is_empty()
	}
}

/// A decimal number with no sign and no leading zero.
fn numeric(text: &str) -> Option<u64> {
	if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) || (text.len() > 1 && text.starts_with('0')) {
		return None;
	}
	text.parse().ok()
}

impl PartialOrd for Version {
	fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
		Some(self.cmp(other))
	}
}

impl Ord for Version {
	/// The order of semantic versions: a prerelease comes before its release.
	fn cmp(&self, other: &Self) -> std::cmp::Ordering {
		use std::cmp::Ordering;
		self.core
			.cmp(&other.core)
			.then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
				(true, true) => Ordering::Equal,
				(true, false) => Ordering::Greater,
				(false, true) => Ordering::Less,
				(false, false) => {
					for (a, b) in self.pre.iter().zip(&other.pre) {
						let order = match (a.parse::<u64>(), b.parse::<u64>()) {
							(Ok(x), Ok(y)) => x.cmp(&y),
							(Ok(_), Err(_)) => Ordering::Less,
							(Err(_), Ok(_)) => Ordering::Greater,
							(Err(_), Err(_)) => a.cmp(b),
						};
						if order != Ordering::Equal {
							return order;
						}
					}
					self.pre.len().cmp(&other.pre.len())
				}
			})
	}
}

/// The update endpoint for the Tauri updater. The updater fills in the four `{{...}}` values. `base` is the
/// origin of the update host, for example `https://dev.asterra.org`.
pub fn endpoint(base: &Url, channel: Channel, bucket: u8) -> String {
	let origin = base.origin().ascii_serialization();
	format!(
		"{origin}/download/update/{}/{{{{target}}}}/{{{{arch}}}}/{{{{bundle_type}}}}/{{{{current_version}}}}?b={}",
		channel.as_str(),
		bucket.min(BUCKETS - 1)
	)
}

/// The parts of an offer that the app checks before it downloads anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
	pub version: String,
	pub url: String,
	pub notes: Option<String>,
	/// The `signature` of the endpoint: the base64 of the text of the `.sig` file.
	pub signature: String,
}

/// Why the app refuses an offer.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OfferError {
	#[error("The offered version is not a valid version.")]
	Version,
	#[error("The offered version is not higher than the version of the app.")]
	NotHigher,
	#[error("The stable channel cannot get a prerelease.")]
	Prerelease,
	#[error("The file is not on the update host.")]
	Host,
	#[error("The file is not in the folder of the offered version.")]
	Path,
	#[error("The release notes are not the GitHub release of the version or the commits of a preview build.")]
	Notes,
	#[error("The signature is not for the offered file.")]
	Signature,
}

/// Checks an offer. `current` is the version of the app. `base` is the update host of the build.
pub fn check_offer(offer: &Offer, current: &str, channel: Channel, base: &Url) -> Result<(), OfferError> {
	let version = Version::parse(&offer.version).ok_or(OfferError::Version)?;
	let current = Version::parse(current).ok_or(OfferError::Version)?;
	if version <= current {
		return Err(OfferError::NotHigher);
	}
	if channel == Channel::Stable && version.is_prerelease() {
		return Err(OfferError::Prerelease);
	}
	let url = Url::parse(&offer.url).map_err(|_| OfferError::Host)?;
	if url.scheme() != base.scheme()
		|| url.origin() != base.origin()
		|| url.query().is_some()
		|| url.fragment().is_some()
	{
		return Err(OfferError::Host);
	}
	let name = file_name(&url, &offer.version).ok_or(OfferError::Path)?;
	if !notes_allowed(offer.notes.as_deref(), &offer.version, version.is_prerelease()) {
		return Err(OfferError::Notes);
	}
	let signed = signed_comment(&offer.signature).ok_or(OfferError::Signature)?;
	if signed.file.as_deref() != Some(name) {
		return Err(OfferError::Signature);
	}
	// The updater also does this check after the download (`requireSignedVersion`). Here it comes before.
	if signed.version.is_some_and(|signed| signed != offer.version) {
		return Err(OfferError::Signature);
	}
	Ok(())
}

/// True when the notes are the GitHub Release of the version. A prerelease can also have the commits of its build:
/// a preview build has no GitHub Release.
fn notes_allowed(notes: Option<&str>, version: &str, prerelease: bool) -> bool {
	let Some(notes) = notes else {
		return false;
	};
	if notes.strip_prefix(RELEASES_URL) == Some(version) {
		return true;
	}
	prerelease
		&& notes.strip_prefix(COMMITS_URL).is_some_and(|commit| {
			commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
		})
}

/// The file name of `/download/<version>/<name>`, when the name holds `_<version>_`. The release workflow names
/// each file `Asterra_<version>_<os>_<arch>.<ext>`.
fn file_name<'a>(url: &'a Url, version: &str) -> Option<&'a str> {
	let rest = url.path().strip_prefix("/download/")?;
	let (folder, name) = rest.split_once('/')?;
	let safe = !name.is_empty()
		&& name
			.bytes()
			.all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-');
	(folder == version && safe && name.contains(&format!("_{version}_"))).then_some(name)
}

/// The file name and the app version in the trusted comment of a minisign signature.
struct SignedComment {
	file: Option<String>,
	version: Option<String>,
}

/// Reads the trusted comment of a minisign signature. The Tauri signer writes tab-separated fields:
/// `timestamp:<seconds>`, `file:<name>` and, with `--app-version`, `version:<version>`. The public key signs the
/// trusted comment, and the updater checks that signature, so the fields cannot change.
fn signed_comment(signature: &str) -> Option<SignedComment> {
	let bytes = base64::engine::general_purpose::STANDARD
		.decode(signature.trim())
		.ok()?;
	let text = String::from_utf8(bytes).ok()?;
	let comment = text.lines().find_map(|line| line.strip_prefix("trusted comment: "))?;
	let field = |key: &str| {
		comment
			.split('\t')
			.find_map(|part| part.strip_prefix(key))
			.map(str::to_owned)
	};
	Some(SignedComment {
		file: field("file:"),
		version: field("version:"),
	})
}

/// "Later" for one version: the app does not show its notice again before `until_ms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Later {
	pub version: String,
	pub until_ms: u64,
}

impl Later {
	pub fn new(version: &str, now_ms: u64) -> Self {
		Self {
			version: version.to_owned(),
			until_ms: now_ms.saturating_add(LATER_MS),
		}
	}
}

/// True when the app shows the notice of `version`: no "Later" for this version, or its time is over.
pub fn show_notice(version: &str, later: Option<&Later>, now_ms: u64) -> bool {
	!matches!(later, Some(later) if later.version == version && now_ms < later.until_ms)
}

/// The time from a finished check to the next automatic check. After a check with no error it is 24 hours.
/// `failures` is the number of failed checks in sequence: the first gives 15 minutes, and each more failure
/// doubles the time, up to 24 hours.
pub fn next_check_wait_ms(failures: u32) -> u64 {
	match failures {
		0 => CHECK_INTERVAL_MS,
		// 15 minutes doubled 7 times is more than 24 hours, so a larger shift is not necessary.
		_ => (RETRY_FIRST_MS << (failures - 1).min(7)).min(CHECK_INTERVAL_MS),
	}
}

/// True when an automatic check is due. A build with no public key or no update host never checks, and the
/// person can turn the checks off. The first check is 30 seconds after the start. The next check comes
/// `next_check_wait_ms(failures)` after the last one: 24 hours, or sooner after a failed check.
pub fn check_due(
	configured: bool,
	enabled: bool,
	started_ms: u64,
	last_check_ms: Option<u64>,
	failures: u32,
	now_ms: u64,
) -> bool {
	if !configured || !enabled {
		return false;
	}
	match last_check_ms {
		None => now_ms >= started_ms.saturating_add(FIRST_CHECK_DELAY_MS),
		Some(last) => now_ms >= last.saturating_add(next_check_wait_ms(failures)),
	}
}

/// Why the app does not install.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum InstallError {
	#[error("Unlock the app first.")]
	Locked,
	#[error("No update is ready to install.")]
	NoUpdate,
}

/// An install needs an unlocked app and a checked offer. The lock hides the notice, and this gate also refuses
/// a call that comes while the app is locked.
pub fn install_gate(locked: bool, has_offer: bool) -> Result<(), InstallError> {
	if locked {
		return Err(InstallError::Locked);
	}
	if !has_offer {
		return Err(InstallError::NoUpdate);
	}
	Ok(())
}

/// The update choices of the person and the state of "Later", in `workspaces.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdatePrefs {
	/// Automatic checks. "Check now" works also when they are off.
	pub check: bool,
	pub channel: Channel,
	/// 0 to 99, random, set one time.
	pub bucket: Option<u8>,
	pub later: Option<Later>,
}

impl Default for UpdatePrefs {
	fn default() -> Self {
		Self {
			check: true,
			channel: Channel::Stable,
			bucket: None,
			later: None,
		}
	}
}

/// A random bucket from 0 to 99.
pub fn random_bucket() -> u8 {
	let mut byte = [0u8; 1];
	loop {
		getrandom::fill(&mut byte).expect("the system random source failed");
		// 200 is the largest multiple of 100 that a byte holds, so each bucket has the same chance.
		if byte[0] < 200 {
			return byte[0] % BUCKETS;
		}
	}
}
