const encoder = new TextEncoder();

function toHex(digest: ArrayBuffer): string {
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The SHA-256 of a string or bytes, as lowercase hex. */
export async function sha256Hex(data: string | ArrayBuffer | Uint8Array): Promise<string> {
	const bytes = typeof data === "string" ? encoder.encode(data) : data;
	return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

/** The SHA-256 of a stream, as lowercase hex. The bytes go through one time, and they do not stay in memory. */
export async function sha256StreamHex(stream: ReadableStream<Uint8Array>): Promise<string> {
	const digest = new crypto.DigestStream("SHA-256");
	await stream.pipeTo(digest);
	return toHex(await digest.digest);
}

/** The HMAC-SHA256 of a string with a key of raw bytes. */
export async function hmacSha256(key: Uint8Array, data: string): Promise<Uint8Array> {
	const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
}

/** `length` random bytes as unpadded base64url. */
export function randomToken(length = 32): string {
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	return base64UrlEncode(bytes);
}

export function base64UrlEncode(bytes: Uint8Array): string {
	return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Decodes base64url without padding. Throws on characters outside the alphabet. */
export function base64UrlToBytes(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("not base64url");
	return base64ToBytes(text.replaceAll("-", "+").replaceAll("_", "/"));
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

/** Decodes standard base64. Throws on characters outside the alphabet. */
export function base64ToBytes(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** Compares two secrets in constant time for equal lengths. */
export function sameSecret(given: string, expected: string): boolean {
	const a = encoder.encode(given);
	const b = encoder.encode(expected);
	return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}
