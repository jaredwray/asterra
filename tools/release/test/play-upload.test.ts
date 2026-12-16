import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseServiceAccount, type Track, uploadBundle } from "../src/play-upload.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});
const account = { client_email: "release@asterra-test.iam.gserviceaccount.com", private_key: privateKey };
const ACCESS_TOKEN = "ya29.secret-access-token";
// The hosts and the paths of the Google documentation, as text. A wrong host in the tool must fail a test.
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_URL = "https://androidpublisher.googleapis.com";
const EDITS = `${API_URL}/androidpublisher/v3/applications/org.asterra.app/edits`;

interface Call {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: unknown;
}

/** A fake of the Google hosts. `failAt` names the step that answers with an error. */
function google(failAt?: string) {
	const calls: Call[] = [];
	const send = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		calls.push({
			method: init?.method ?? "GET",
			url,
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: init?.body,
		});
		const step = url === TOKEN_URL ? "token" : url.includes("/bundles") ? "bundles" : url.split("/edits")[1];
		if (step === failAt) {
			return Response.json({ error: { message: "The caller does not have permission" } }, { status: 403 });
		}
		if (step === "token") return Response.json({ access_token: ACCESS_TOKEN });
		if (step === "") return Response.json({ id: "edit-1" });
		if (step === "bundles") return Response.json({ versionCode: 2000 });
		return Response.json({});
	}) as typeof fetch;
	return { calls, send };
}

function upload(send: typeof fetch, track: Track = "internal") {
	return uploadBundle({
		account,
		packageName: "org.asterra.app",
		bundle: new Uint8Array([1, 2, 3]),
		track,
		status: "completed",
		releaseName: "0.2.0",
		fetch: send,
		now: 1_800_000_000,
	});
}

describe("the upload of the Android bundle to Google Play", () => {
	// Google Play applies an edit only at the commit. The commit must come after the bundle and the track, and the
	// assertion must be one that Google accepts: signed by the key of the account, for the publisher scope only.
	it("signs in as the service account, then uploads the bundle, sets the track and commits", async () => {
		const { calls, send } = google();
		expect(await upload(send)).toEqual({ versionCode: 2000 });

		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			`POST ${TOKEN_URL}`,
			`POST ${EDITS}`,
			`POST ${API_URL}/upload/androidpublisher/v3/applications/org.asterra.app/edits/edit-1/bundles?uploadType=media`,
			`PUT ${EDITS}/edit-1/tracks/internal`,
			`POST ${EDITS}/edit-1:commit`,
		]);
		const assertion = new URLSearchParams(calls[0]?.body as string).get("assertion") ?? "";
		const [header, claims, signature] = assertion.split(".");
		const verified = createVerify("RSA-SHA256")
			.update(`${header}.${claims}`)
			.verify(publicKey, Buffer.from(signature ?? "", "base64url"));
		expect(verified).toBe(true);
		expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toEqual({
			iss: account.client_email,
			scope: "https://www.googleapis.com/auth/androidpublisher",
			aud: TOKEN_URL,
			iat: 1_800_000_000,
			exp: 1_800_000_600,
		});
		expect(calls[2]?.body).toEqual(new Uint8Array([1, 2, 3]));
		expect(JSON.parse(calls[3]?.body as string)).toEqual({
			track: "internal",
			releases: [{ name: "0.2.0", versionCodes: ["2000"], status: "completed" }],
		});
		for (const call of calls.slice(1)) expect(call.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
	});

	// A failed step must leave the track as it was, and the job log is public: no token in the error.
	it.each(["bundles", "/edit-1/tracks/internal"])("does not commit after a failure of %s", async (failAt) => {
		const { calls, send } = google(failAt);
		const error = await upload(send).catch((reason: Error) => reason);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("HTTP 403, The caller does not have permission");
		expect((error as Error).message).not.toContain(ACCESS_TOKEN);
		expect(calls.some((call) => call.url.endsWith(":commit"))).toBe(false);
	});

	// Public store releases are not in phase 1, so the tool cannot reach the production track.
	it("refuses the production track before it sends a request", async () => {
		const { calls, send } = google();
		await expect(upload(send, "production" as Track)).rejects.toThrow("The track must be one of");
		expect(calls).toEqual([]);
	});

	// The key is a secret. An error about it goes to the job log.
	it("does not repeat a bad service account key in its error", () => {
		expect(() => parseServiceAccount("-----BEGIN PRIVATE KEY-----")).toThrow("The service account key is not JSON.");
		expect(() => parseServiceAccount('{"client_email":"a@b"}')).toThrow("no client_email or no private_key");
	});
});
