// Uploads the signed Android bundle of the Asterra app to a test track of Google Play (src/play-upload.ts). The
// release workflow runs it:
//   node tools/release/play-upload.ts --bundle <file.aab> --name <version> [--track internal] [--status completed]
// The environment variable GOOGLE_PLAY_SERVICE_ACCOUNT holds the JSON text of the service account key. The
// application id is `identifier` of apps/client/src-tauri/tauri.conf.json.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseServiceAccount, type ReleaseStatus, type Track, uploadBundle } from "./src/play-upload.ts";

const { values } = parseArgs({
	options: {
		bundle: { type: "string" },
		name: { type: "string" },
		track: { type: "string", default: "internal" },
		status: { type: "string", default: "completed" },
	},
});

try {
	if (!values.bundle || !values.name) throw new Error("--bundle and --name are required");
	const key = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT;
	if (!key) throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT is not set.");
	const config = JSON.parse(
		readFileSync(new URL("../../apps/client/src-tauri/tauri.conf.json", import.meta.url), "utf8"),
	) as { identifier: string };
	const { versionCode } = await uploadBundle({
		account: parseServiceAccount(key),
		packageName: config.identifier,
		bundle: readFileSync(values.bundle),
		track: values.track as Track,
		status: values.status as ReleaseStatus,
		releaseName: values.name,
		// A large bundle on a slow link: 10 minutes for each request.
		fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10 * 60 * 1000) }),
		now: Math.floor(Date.now() / 1000),
	});
	console.log(`Google Play has version code ${versionCode} of ${config.identifier} on the track ${values.track}.`);
} catch (error) {
	console.error(error instanceof Error ? error.message : "The upload failed.");
	process.exit(1);
}
