//! The origin rules for a workspace that the person types.

use std::fmt;

use serde::{Deserialize, Serialize};
use url::{Host, Url};

/// The reasons to refuse a typed hostname. The shell shows a message for each.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum HostError {
	#[error("Enter a hostname, for example work.example.com.")]
	Empty,
	#[error("Use a hostname with https, not a different scheme.")]
	Scheme,
	#[error("Enter the hostname without a port.")]
	Port,
	#[error("Enter the hostname without a path, a query or a fragment.")]
	Path,
	#[error("Enter the hostname without a user name or a password.")]
	UserInfo,
	#[error("Enter a hostname, not an IP address.")]
	IpAddress,
	#[error("This is not a valid public hostname.")]
	Invalid,
}

/// The origin of a workspace: `https://<host>`, or `http://localhost:<port>` in a debug build.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Origin {
	scheme: String,
	host: String,
	port: Option<u16>,
}

impl Origin {
	pub fn scheme(&self) -> &str {
		&self.scheme
	}

	/// The hostname in ASCII (punycode for an international name).
	pub fn host(&self) -> &str {
		&self.host
	}

	pub fn port(&self) -> Option<u16> {
		self.port
	}

	/// The URL of `/.well-known/asterra` on this origin.
	pub fn well_known_url(&self) -> Url {
		Url::parse(&format!("{self}/.well-known/asterra")).expect("an origin always makes a valid URL")
	}

	/// The URL of `path` on this origin. `path` must start with `/`.
	pub fn join(&self, path: &str) -> Option<Url> {
		if !path.starts_with('/') || path.starts_with("//") {
			return None;
		}
		let url = Url::parse(&format!("{self}{path}")).ok()?;
		self.matches(&url).then_some(url)
	}

	/// True when `url` has exactly this scheme, host and port.
	pub fn matches(&self, url: &Url) -> bool {
		url.scheme() == self.scheme
			&& url.host_str() == Some(self.host.as_str())
			&& url.port_or_known_default() == Some(self.effective_port())
	}

	fn effective_port(&self) -> u16 {
		self.port.unwrap_or(if self.scheme == "https" { 443 } else { 80 })
	}

	/// True for a debug origin on the local host.
	pub fn is_local(&self) -> bool {
		self.scheme == "http"
	}
}

impl fmt::Display for Origin {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self.port {
			Some(port) => write!(f, "{}://{}:{port}", self.scheme, self.host),
			None => write!(f, "{}://{}", self.scheme, self.host),
		}
	}
}

impl From<Origin> for String {
	fn from(origin: Origin) -> Self {
		origin.to_string()
	}
}

impl TryFrom<String> for Origin {
	type Error = HostError;

	/// Reads a saved origin. A saved origin obeys the same rules as a typed one, and the store also accepts a
	/// local origin, because only a debug build can save one.
	fn try_from(value: String) -> Result<Self, Self::Error> {
		parse_typed_host(&value, true)
	}
}

/// Reads a hostname that the person typed, and returns the origin to check.
///
/// The input is a bare hostname or `https://<hostname>`, with an optional `/` at the end. The function refuses
/// a different scheme, a port, a path, a query, a fragment, user information, an IP address and a name with
/// one label. With `allow_local_http` (a debug build only), it also accepts `http://localhost:<port>` and
/// `http://127.0.0.1:<port>`.
pub fn parse_typed_host(input: &str, allow_local_http: bool) -> Result<Origin, HostError> {
	let trimmed = input.trim();
	if trimmed.is_empty() {
		return Err(HostError::Empty);
	}
	if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
		return Err(HostError::Invalid);
	}
	if allow_local_http && let Some(origin) = local_origin(trimmed)? {
		return Ok(origin);
	}
	let lower = trimmed.to_lowercase();
	let with_scheme = if let Some((scheme, _)) = lower.split_once("://") {
		if scheme != "https" {
			return Err(HostError::Scheme);
		}
		lower
	} else {
		if lower.contains(':') && !lower.contains('@') && !lower.starts_with('[') {
			return Err(HostError::Port);
		}
		format!("https://{lower}")
	};
	// Find user information, a port and a path in the raw text. The URL parser removes a default port and
	// adds a path of "/", so it cannot tell "https://a.example:443" or "https://a.example/" from the rest.
	let authority_and_rest = &with_scheme["https://".len()..];
	let authority_end = authority_and_rest
		.find(['/', '?', '#'])
		.unwrap_or(authority_and_rest.len());
	let (authority, rest) = authority_and_rest.split_at(authority_end);
	if authority.contains('@') {
		return Err(HostError::UserInfo);
	}
	if authority.starts_with('[') {
		return Err(HostError::IpAddress);
	}
	if authority.contains(':') {
		return Err(HostError::Port);
	}
	if !(rest.is_empty() || rest == "/") {
		return Err(HostError::Path);
	}
	let url = Url::parse(&with_scheme).map_err(|_| HostError::Invalid)?;
	let host = match url.host() {
		Some(Host::Domain(domain)) => domain.trim_end_matches('.').to_owned(),
		Some(Host::Ipv4(_) | Host::Ipv6(_)) => return Err(HostError::IpAddress),
		None => return Err(HostError::Invalid),
	};
	check_public_hostname(&host)?;
	Ok(Origin {
		scheme: "https".into(),
		host,
		port: None,
	})
}

/// Rules for a public DNS name in ASCII: at least two labels, letters, digits and hyphens, no hyphen at the
/// start or the end of a label, and a length limit.
fn check_public_hostname(host: &str) -> Result<(), HostError> {
	if host.is_empty() || host.len() > 253 {
		return Err(HostError::Invalid);
	}
	let labels: Vec<&str> = host.split('.').collect();
	if labels.len() < 2 {
		return Err(HostError::Invalid);
	}
	for label in &labels {
		let valid = !label.is_empty()
			&& label.len() <= 63
			&& !label.starts_with('-')
			&& !label.ends_with('-')
			&& label
				.bytes()
				.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-');
		if !valid {
			return Err(HostError::Invalid);
		}
	}
	// The last label of a public name is not all digits. Thus "10.0.0.300" does not pass as a name.
	if labels.last().is_some_and(|tld| tld.bytes().all(|c| c.is_ascii_digit())) {
		return Err(HostError::IpAddress);
	}
	Ok(())
}

/// `http://localhost:<port>` or `http://127.0.0.1:<port>`, for tests against `wrangler dev`.
fn local_origin(input: &str) -> Result<Option<Origin>, HostError> {
	let Some(rest) = input.strip_prefix("http://") else {
		return Ok(None);
	};
	let rest = rest.strip_suffix('/').unwrap_or(rest);
	let Some((host, port)) = rest.split_once(':') else {
		return Ok(None);
	};
	if host != "localhost" && host != "127.0.0.1" {
		return Ok(None);
	}
	if port.is_empty() || !port.bytes().all(|c| c.is_ascii_digit()) {
		return Err(HostError::Path);
	}
	let port: u16 = port.parse().map_err(|_| HostError::Port)?;
	if port == 0 {
		return Err(HostError::Port);
	}
	Ok(Some(Origin {
		scheme: "http".into(),
		host: host.into(),
		port: Some(port),
	}))
}
