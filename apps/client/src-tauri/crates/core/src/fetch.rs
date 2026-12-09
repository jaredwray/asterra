//! The HTTP client that reads `/.well-known/asterra`.
//!
//! It sends no cookie, follows no redirect (the [`Verifier`](crate::well_known::Verifier) decides), stops
//! reading after [`MAX_BODY_BYTES`] and has a timeout.

use std::time::Duration;

use reqwest::header::{ACCEPT, LOCATION};
use url::Url;

use crate::well_known::{FetchError, HttpGet, HttpReply, MAX_BODY_BYTES};

/// The `reqwest` transport.
#[derive(Debug, Clone)]
pub struct ReqwestGet {
	client: reqwest::Client,
}

impl ReqwestGet {
	/// A client with a timeout of 10 seconds and a connect timeout of 5 seconds.
	pub fn new(app_version: &str) -> Result<Self, FetchError> {
		Self::with_timeouts(app_version, Duration::from_secs(10), Duration::from_secs(5))
	}

	/// A client with the given timeouts. The tests use short timeouts.
	pub fn with_timeouts(app_version: &str, total: Duration, connect: Duration) -> Result<Self, FetchError> {
		let client = reqwest::Client::builder()
			.redirect(reqwest::redirect::Policy::none())
			.timeout(total)
			.connect_timeout(connect)
			.user_agent(format!("Asterra-App/{app_version}"))
			.build()
			.map_err(|_| FetchError::Connect)?;
		Ok(Self { client })
	}
}

impl HttpGet for ReqwestGet {
	fn get(&self, url: &Url) -> impl Future<Output = Result<HttpReply, FetchError>> + Send {
		let request = self.client.get(url.as_str()).header(ACCEPT, "application/json");
		async move {
			let mut response = request.send().await.map_err(map_error)?;
			let status = response.status().as_u16();
			let location = response
				.headers()
				.get(LOCATION)
				.and_then(|value| value.to_str().ok())
				.map(str::to_owned);
			let mut body = Vec::new();
			while let Some(chunk) = response.chunk().await.map_err(map_error)? {
				if body.len() + chunk.len() > MAX_BODY_BYTES {
					return Err(FetchError::TooLarge);
				}
				body.extend_from_slice(&chunk);
			}
			Ok(HttpReply { status, location, body })
		}
	}
}

fn map_error(error: reqwest::Error) -> FetchError {
	if error.is_timeout() {
		FetchError::Timeout
	} else {
		FetchError::Connect
	}
}
