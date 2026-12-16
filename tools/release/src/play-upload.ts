// The upload of the Android bundle of the Asterra app to a test track of Google Play. The release workflow runs
// it (tools/release/play-upload.ts). It uses the Google Play Developer API with a service account, and no
// package: the job that holds the service account key runs only this file and Node.
//
// The steps are one edit: make the edit, upload the bundle, set the release of the track, commit. Google Play
// applies nothing before the commit. Thus a failure in a step leaves the track as it was.

import { createSign } from "node:crypto";

/** The fields of a service account key file that the upload reads. */
export interface ServiceAccount {
	client_email: string;
	private_key: string;
}

/** A test track. The upload refuses `production`: public store releases are not in phase 1. */
const TRACKS = ["internal", "alpha", "beta"] as const;
export type Track = (typeof TRACKS)[number];

/** `draft` is for an app that had no review yet: Google Play accepts only a draft release for it. */
const STATUSES = ["completed", "draft"] as const;
export type ReleaseStatus = (typeof STATUSES)[number];

export interface UploadOptions {
	account: ServiceAccount;
	/** The application id, which is `identifier` of tauri.conf.json. */
	packageName: string;
	bundle: Uint8Array;
	track: Track;
	status: ReleaseStatus;
	/** The name of the release in the Play Console, for example the version. */
	releaseName: string;
	fetch: typeof fetch;
	/** The time in seconds since the epoch. */
	now: number;
}

// The token host is fixed. The upload does not read `token_uri` of the key file, so a changed key file cannot
// send the signed assertion to a different host.
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_URL = "https://androidpublisher.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** Reads the JSON text of a service account key. The error never holds the text. */
export function parseServiceAccount(text: string): ServiceAccount {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("The service account key is not JSON.");
	}
	const account = value as Partial<ServiceAccount> | null;
	if (typeof account?.client_email !== "string" || typeof account.private_key !== "string") {
		throw new Error("The service account key has no client_email or no private_key.");
	}
	return { client_email: account.client_email, private_key: account.private_key };
}

function base64url(value: string | Uint8Array): string {
	return Buffer.from(value).toString("base64url");
}

/** The signed JWT that the token host exchanges for an access token. It is valid for 10 minutes. */
function signedAssertion(account: ServiceAccount, now: number): string {
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const claims = base64url(
		JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 600 }),
	);
	const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(account.private_key);
	return `${header}.${claims}.${base64url(signature)}`;
}

/** Sends one request. An error names the step, the status and the message of Google. It never holds a token. */
async function call<T>(send: typeof fetch, step: string, url: string, init: RequestInit): Promise<T> {
	const response = await send(url, init);
	const text = await response.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = null;
	}
	if (!response.ok) {
		const error = (body as { error?: unknown } | null)?.error;
		const detail =
			typeof error === "string" ? error : ((error as { message?: unknown } | undefined)?.message ?? "no message");
		throw new Error(`Google Play refused the step "${step}": HTTP ${response.status}, ${String(detail).slice(0, 300)}`);
	}
	if (body === null || typeof body !== "object") {
		throw new Error(`Google Play gave no JSON answer for the step "${step}".`);
	}
	return body as T;
}

/** Uploads a bundle and makes it the release of a test track. Returns the version code that Google Play read. */
export async function uploadBundle(options: UploadOptions): Promise<{ versionCode: number }> {
	const { account, packageName, bundle, track, status, releaseName, now } = options;
	if (!PACKAGE_NAME.test(packageName)) throw new Error(`"${packageName}" is not an application id.`);
	if (!TRACKS.includes(track)) throw new Error(`The track must be one of: ${TRACKS.join(", ")}.`);
	if (!STATUSES.includes(status)) throw new Error(`The status must be one of: ${STATUSES.join(", ")}.`);
	if (bundle.byteLength === 0) throw new Error("The bundle is empty.");

	const token = await call<{ access_token?: unknown }>(options.fetch, "token", TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion: signedAssertion(account, now),
		}).toString(),
	});
	if (typeof token.access_token !== "string" || token.access_token === "") {
		throw new Error("Google gave no access token.");
	}
	const authorization = { authorization: `Bearer ${token.access_token}` };
	const json = { ...authorization, "content-type": "application/json" };
	const edits = `${API_URL}/androidpublisher/v3/applications/${packageName}/edits`;

	const edit = await call<{ id?: unknown }>(options.fetch, "make the edit", edits, { method: "POST", headers: json });
	if (typeof edit.id !== "string" || !/^[\w-]+$/.test(edit.id)) throw new Error("Google Play gave no edit id.");

	const uploaded = await call<{ versionCode?: unknown }>(
		options.fetch,
		"upload the bundle",
		`${API_URL}/upload/androidpublisher/v3/applications/${packageName}/edits/${edit.id}/bundles?uploadType=media`,
		{ method: "POST", headers: { ...authorization, "content-type": "application/octet-stream" }, body: bundle },
	);
	const versionCode = uploaded.versionCode;
	if (typeof versionCode !== "number" || !Number.isSafeInteger(versionCode) || versionCode <= 0) {
		throw new Error("Google Play gave no version code for the bundle.");
	}

	await call(options.fetch, "set the track", `${edits}/${edit.id}/tracks/${track}`, {
		method: "PUT",
		headers: json,
		body: JSON.stringify({ track, releases: [{ name: releaseName, versionCodes: [String(versionCode)], status }] }),
	});
	await call(options.fetch, "commit the edit", `${edits}/${edit.id}:commit`, { method: "POST", headers: json });
	return { versionCode };
}
