//! The check of `/.well-known/asterra`, before the app saves a workspace.
//!
//! The rules (`apps/client/README.md` › `/.well-known/asterra`):
//!
//! 1. The typed hostname obeys [`parse_typed_host`].
//! 2. The app reads `https://<hostname>/.well-known/asterra` with no cookie, a size limit and a timeout.
//! 3. It follows at most one 308 redirect. The target obeys rule 1, and its path is `/.well-known/asterra`.
//! 4. The saved origin is the origin of the final URL, and `host` in the body is exactly that hostname.
//! 5. When the final hostname is not the typed hostname, the person confirms the final hostname.
//!
//! [`Verifier`] is a state machine with no I/O, so the tests can check each step. [`verify_host`] runs it
//! with an [`HttpGet`].

use std::collections::BTreeMap;
use std::future::Future;

use serde::{Deserialize, Serialize};
use url::Url;

use crate::origin::{HostError, Origin, parse_typed_host};

/// The path of the document.
pub const WELL_KNOWN_PATH: &str = "/.well-known/asterra";
/// The largest body that the app reads.
pub const MAX_BODY_BYTES: usize = 16 * 1024;

/// The document. Unknown fields are ignored, so a later instance can add fields.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WellKnown {
	pub product: String,
	pub host: String,
	pub api: u32,
	pub capabilities: BTreeMap<String, u32>,
}

/// One answer of the server. The client never follows a redirect itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpReply {
	pub status: u16,
	pub location: Option<String>,
	pub body: Vec<u8>,
}

/// The errors of a transport.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FetchError {
	#[error("The server did not answer in time.")]
	Timeout,
	#[error("The answer of the server is too large.")]
	TooLarge,
	#[error("The app cannot connect to the server.")]
	Connect,
}

/// The reasons to refuse a host. The shell shows the message.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum VerifyError {
	#[error(transparent)]
	Host(#[from] HostError),
	#[error(transparent)]
	Fetch(#[from] FetchError),
	#[error("This host is not an Asterra workspace.")]
	NotAsterra,
	#[error("This Asterra version is not supported by the app.")]
	Unsupported,
	#[error("The host sent a redirect that the app does not accept.")]
	Redirect,
	#[error("The host does not give its own name. The app does not save it.")]
	HostMismatch,
}

/// A host that passed the check. The store saves `origin` only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Verified {
	pub origin: Origin,
	pub typed_host: String,
	pub final_host: String,
	/// True when the final hostname is not the typed hostname. Then the person must confirm `final_host`.
	pub needs_confirm: bool,
	pub native_bridge: u32,
}

/// The next step of a check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
	/// Read this URL and give the answer to [`Verifier::on_reply`].
	Fetch(Url),
	Done(Verified),
}

/// The state of one check.
#[derive(Debug, Clone)]
pub struct Verifier {
	typed: Origin,
	current: Origin,
	redirected: bool,
	allow_local_http: bool,
}

impl Verifier {
	/// Starts a check. Returns the verifier and the first URL to read.
	pub fn start(typed: &str, allow_local_http: bool) -> Result<(Self, Url), VerifyError> {
		let origin = parse_typed_host(typed, allow_local_http)?;
		let url = origin.well_known_url();
		Ok((
			Self {
				typed: origin.clone(),
				current: origin,
				redirected: false,
				allow_local_http,
			},
			url,
		))
	}

	/// Takes the answer for the last URL.
	pub fn on_reply(&mut self, reply: &HttpReply) -> Result<Step, VerifyError> {
		match reply.status {
			200 => self.finish(&reply.body).map(Step::Done),
			308 if !self.redirected => {
				let target = self.redirect_target(reply.location.as_deref())?;
				self.redirected = true;
				Ok(Step::Fetch(target))
			}
			301 | 302 | 303 | 307 | 308 => Err(VerifyError::Redirect),
			_ => Err(VerifyError::NotAsterra),
		}
	}

	/// The target of a 308 must be an absolute URL on an origin that obeys the typed-host rules, with the path
	/// `/.well-known/asterra` and no query or fragment.
	fn redirect_target(&mut self, location: Option<&str>) -> Result<Url, VerifyError> {
		let location = location.ok_or(VerifyError::Redirect)?;
		let url = Url::parse(location).map_err(|_| VerifyError::Redirect)?;
		if url.path() != WELL_KNOWN_PATH || url.query().is_some() || url.fragment().is_some() {
			return Err(VerifyError::Redirect);
		}
		if !url.username().is_empty() || url.password().is_some() {
			return Err(VerifyError::Redirect);
		}
		let origin_text = url.origin().ascii_serialization();
		let origin = parse_typed_host(&origin_text, self.allow_local_http).map_err(|_| VerifyError::Redirect)?;
		// A redirect cannot move a public host to the local host, or the reverse.
		if origin.is_local() != self.typed.is_local() {
			return Err(VerifyError::Redirect);
		}
		self.current = origin;
		Ok(url)
	}

	fn finish(&self, body: &[u8]) -> Result<Verified, VerifyError> {
		if body.len() > MAX_BODY_BYTES {
			return Err(FetchError::TooLarge.into());
		}
		let document = parse(body)?;
		if document.host != self.current.host() {
			return Err(VerifyError::HostMismatch);
		}
		let native_bridge = document.capabilities.get("native_bridge").copied().unwrap_or(0);
		Ok(Verified {
			origin: self.current.clone(),
			typed_host: self.typed.host().to_owned(),
			final_host: self.current.host().to_owned(),
			needs_confirm: self.current != self.typed,
			native_bridge,
		})
	}
}

/// Parses and checks a body: the product, the API level and the bridge capability.
pub fn parse(body: &[u8]) -> Result<WellKnown, VerifyError> {
	let document: WellKnown = serde_json::from_slice(body).map_err(|_| VerifyError::NotAsterra)?;
	if document.product != "asterra" || document.host.is_empty() || document.host.len() > 253 {
		return Err(VerifyError::NotAsterra);
	}
	if document.api != 1 || document.capabilities.get("native_bridge").copied().unwrap_or(0) < 1 {
		return Err(VerifyError::Unsupported);
	}
	Ok(document)
}

/// A transport that reads one URL with no cookie and does not follow a redirect.
pub trait HttpGet {
	fn get(&self, url: &Url) -> impl Future<Output = Result<HttpReply, FetchError>> + Send;
}

/// Runs a full check with `http`.
pub async fn verify_host(typed: &str, http: &impl HttpGet, allow_local_http: bool) -> Result<Verified, VerifyError> {
	let (mut verifier, mut url) = Verifier::start(typed, allow_local_http)?;
	loop {
		let reply = http.get(&url).await?;
		match verifier.on_reply(&reply)? {
			Step::Fetch(next) => url = next,
			Step::Done(verified) => return Ok(verified),
		}
	}
}
