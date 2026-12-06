//! Random ids from the system source.

/// Returns `bytes` random bytes as lowercase hex.
///
/// # Panics
/// When the system has no random source. The app cannot make safe ids without one.
pub fn random_hex(bytes: usize) -> String {
	let mut buffer = vec![0u8; bytes];
	getrandom::fill(&mut buffer).expect("the system random source failed");
	to_hex(&buffer)
}

/// Returns 16 random bytes, for example the id of a webview data store.
///
/// # Panics
/// When the system has no random source.
pub fn random_16() -> [u8; 16] {
	let mut buffer = [0u8; 16];
	getrandom::fill(&mut buffer).expect("the system random source failed");
	buffer
}

/// Lowercase hex of `bytes`.
pub fn to_hex(bytes: &[u8]) -> String {
	const DIGITS: &[u8; 16] = b"0123456789abcdef";
	let mut out = String::with_capacity(bytes.len() * 2);
	for byte in bytes {
		out.push(DIGITS[usize::from(byte >> 4)] as char);
		out.push(DIGITS[usize::from(byte & 0x0f)] as char);
	}
	out
}

/// Parses lowercase or uppercase hex. Returns `None` for an odd length or a character that is not hex.
pub fn from_hex(text: &str) -> Option<Vec<u8>> {
	if !text.len().is_multiple_of(2) {
		return None;
	}
	let digit = |c: u8| match c {
		b'0'..=b'9' => Some(c - b'0'),
		b'a'..=b'f' => Some(c - b'a' + 10),
		b'A'..=b'F' => Some(c - b'A' + 10),
		_ => None,
	};
	text.as_bytes()
		.chunks(2)
		.map(|pair| Some((digit(pair[0])? << 4) | digit(pair[1])?))
		.collect()
}

/// True when `text` is exactly `len` lowercase hex characters.
pub fn is_lower_hex(text: &str, len: usize) -> bool {
	text.len() == len && text.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
