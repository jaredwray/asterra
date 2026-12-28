// Base64 helpers for attachments. The operations send file content as base64 in JSON.

const CHUNK = 0x8000;

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let start = 0; start < bytes.length; start += CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK));
	}
	return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

/** Bytes as base64url without padding, the form of WebAuthn values in the operations. */
export function bytesToBase64Url(bytes: Uint8Array): string {
	return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
	return base64ToBytes(text.replaceAll("-", "+").replaceAll("_", "/"));
}

export async function fileToBase64(file: Blob): Promise<string> {
	return bytesToBase64(new Uint8Array(await file.arrayBuffer()));
}

/** The Blob types that `saveBytes` accepts. No browser runs content of these types. */
export type SavedType = "application/octet-stream" | "text/markdown;charset=utf-8";

/**
 * Saves bytes as a file. The default Blob type is application/octet-stream, never the type that a
 * sender gave. Thus the browser downloads the file and never shows it as active content.
 *
 * Give `type` only for content that the app made. The save dialog and the system then know the format.
 */
export function saveBytes(
	bytes: Uint8Array<ArrayBuffer>,
	filename: string,
	type: SavedType = "application/octet-stream",
): void {
	const url = URL.createObjectURL(new Blob([bytes], { type }));
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename || "attachment";
	anchor.rel = "noopener";
	anchor.hidden = true;
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
