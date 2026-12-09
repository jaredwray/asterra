// The update route of the Asterra app (the Tauri updater endpoint):
//   GET /download/update/<channel>/<target>/<arch>/<bundle_type>/<current_version>?b=<bucket>
// It answers 204 when there is no update, else the JSON of the Tauri updater. It reads only the bundled manifest,
// so it touches no binding. The app checks the minisign signature of the file before it installs it.

import {
	type Arch,
	archMatches,
	type Bundle,
	type Channel,
	compareVersions,
	liveReleases,
	type Manifest,
	type Os,
	parseVersion,
	type Version,
} from "./manifest.ts";

export type UpdateRequest = {
	channel: Channel;
	os: Os;
	arch: Exclude<Arch, "universal">;
	bundle: Bundle;
	current: Version;
	/** The update bucket of the app, 0 to 99. A release goes to the buckets below its rollout. */
	bucket: number;
};

export type UpdateOffer = { version: string; url: string; signature: string; notes: string; pub_date: string };

/** The `{{target}}` of the Tauri updater for each OS. */
const TARGETS: Record<string, Os> = { darwin: "macos", windows: "windows", linux: "linux" };
const UPDATE_ARCHES: readonly string[] = ["x86_64", "aarch64"];
/** The bundle types that can update. A macOS app updates from its `.app.tar.gz` archive. */
const UPDATE_BUNDLES: Record<Os, readonly Bundle[]> = { macos: ["app"], windows: ["nsis"], linux: ["deb", "rpm"] };

/** Parses the path segments after `/download/update/` and the bucket. It returns null for a malformed request. */
export function parseUpdateRequest(segments: string[], bucketText: string | null): UpdateRequest | null {
	if (segments.length !== 5) return null;
	const [channel, target, arch, bundle, current] = segments as [string, string, string, string, string];
	if (channel !== "stable" && channel !== "preview") return null;
	const os = TARGETS[target];
	if (!os || !UPDATE_ARCHES.includes(arch)) return null;
	if (!(UPDATE_BUNDLES[os] as readonly string[]).includes(bundle)) return null;
	const version = parseVersion(current);
	if (!version) return null;
	if (bucketText === null || !/^\d{1,2}$/.test(bucketText)) return null;
	return {
		channel,
		os,
		arch: arch as UpdateRequest["arch"],
		bundle: bundle as Bundle,
		current: version,
		bucket: Number(bucketText),
	};
}

/**
 * The update for the app, or null. The offer is the newest live release that is higher than the current version
 * (no downgrade), on the channel (the stable channel never gets a prerelease), in the rollout of the bucket, and
 * with an update file for the OS, the arch and the bundle type. `origin` is the origin of the file URL.
 */
export function findUpdate(manifest: Manifest, request: UpdateRequest, origin: string): UpdateOffer | null {
	for (const release of liveReleases(manifest)) {
		if (request.channel === "stable" && release.channel !== "stable") continue;
		if (request.bucket >= release.rollout) continue;
		if (compareVersions(parseVersion(release.version) as Version, request.current) <= 0) return null;
		const file = release.files.find(
			(candidate) =>
				candidate.sig !== undefined &&
				candidate.os === request.os &&
				candidate.bundle === request.bundle &&
				archMatches(candidate.arch, request.arch),
		);
		if (!file?.sig) continue;
		return {
			version: release.version,
			url: `${origin}/download/${release.version}/${file.name}`,
			signature: file.sig,
			notes: release.notes,
			pub_date: `${release.date}T00:00:00Z`,
		};
	}
	return null;
}

/** Answers a request to the update route. */
export function handleUpdate(request: Request, manifest: Manifest, segments: string[]): Response {
	const headers = { "Cache-Control": "no-store" };
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
	}
	const url = new URL(request.url);
	const parsed = parseUpdateRequest(segments, url.searchParams.get("b"));
	if (!parsed) return Response.json({ error: "bad_request" }, { status: 400, headers });
	const offer = findUpdate(manifest, parsed, url.origin);
	if (!offer) return new Response(null, { status: 204, headers });
	return Response.json(offer, { headers });
}
