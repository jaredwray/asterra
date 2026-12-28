import { prefixedId, Timestamp } from "./common.ts";
import { Actor, IN_SPACE, ItemId, SpaceParam } from "./drive.ts";
import { defineOperation } from "./operation.ts";
import { z } from "./zod.ts";

// The version history of a doc or a sheet. A version is the full content at one revision. The object of the document
// makes a version just before a change that starts a new group of changes. The versions of a file are different:
// see `drive.list_versions`.

export const VERSION_LIMITS = {
	/** The days that a version stays, when no admin changed the setting. */
	defaultDays: 90,
	/** The smallest and the largest number of days of the setting. */
	minDays: 7,
	maxDays: 365,
	/** A change makes a version when the last change is this old, or when the first change of the group is this old. */
	idleMinutes: 15,
	groupMinutes: 60,
	/** The versions of the last 24 hours that are not the last one of a day. */
	recent: 50,
	recentBytes: 28 * 1024 * 1024,
	/** The last version of each earlier day, week or month. */
	old: 200,
	oldBytes: 80 * 1024 * 1024,
	/** The images of one doc that only versions use. */
	images: 200,
	/** The authors that a version names. */
	authors: 20,
	/** The versions that one call of versions.delete names: all that a document can have. */
	perCall: 270,
} as const;

/** The id of a version of a doc or a sheet. The version of a file has a different id (`ver_`). */
export const DocumentVersionId = prefixedId("dvr");

const EDITOR_ONLY = "You need the editor role, because a version can have text that somebody deleted.";

/** The `version_id` of `docs.get`, `docs.get_image` and `sheets.get`. */
export const VersionParam = DocumentVersionId.optional().describe(
	`The id of a version from versions.list, to read that version and not the current content. ${EDITOR_ONLY}`,
);

export const DocumentVersion = z.object({
	id: z.string(),
	/** The revision of the document that the version has. */
	revision: z.number().int(),
	/** The time of the last change in the version. */
	modified_at: Timestamp,
	/** The time of the change that replaced this content. The days of the setting start here. */
	replaced_at: Timestamp,
	/** Who changed the document between the version before and this one. Empty when the server does not know. */
	authors: z.array(Actor),
	/** The count of the authors that `authors` does not name. */
	more_authors: z.number().int(),
	/** The bytes of the content. */
	size: z.number().int(),
});
export type DocumentVersion = z.infer<typeof DocumentVersion>;

const MaxDays = z.number().int().min(VERSION_LIMITS.minDays).max(VERSION_LIMITS.maxDays).nullable();

/** The setting of the version history of the organization. */
export const VersionSettings = z.object({
	/** The days that a version of a doc or a sheet stays. Null for no time limit. */
	max_days: z.number().int().nullable(),
});
export type VersionSettings = z.infer<typeof VersionSettings>;

const KEEP_TEXT =
	"max_days is the number of days that a version stays after a change replaced its content. null gives no time limit. Deleted text stays in the versions for that time, and editors can read it.";

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

export const listDocumentVersions = defineOperation({
	name: "versions.list",
	summary: "List the versions of a doc or a sheet",
	description: `Returns the older versions of a doc or a sheet, newest first, with the time and the authors of each one. The current content is not in the list. Read one with docs.get or sheets.get and its version_id. The server makes a version before a change when the last change is ${VERSION_LIMITS.idleMinutes} minutes old, and one time each hour while people work. After a day it keeps one version for each day, after 30 days one for each week, and after 365 days one for each month. max_days tells how many days a version stays, or null for no time limit. ${EDITOR_ONLY} For the versions of a file, use drive.list_versions. ${IN_SPACE}`,
	http: { method: "GET", path: "/api/v1/documents/{item_id}/versions" },
	scopes: ["drive.read"],
	callers: ["human", "agent", "service"],
	itemGrant: true,
	annotations: READ,
	input: z.strictObject({ space_id: SpaceParam, item_id: ItemId }),
	output: z.object({ versions: z.array(DocumentVersion), max_days: z.number().int().nullable() }),
	errors: ["not_found", "invalid", "conflict"],
});

export const deleteDocumentVersions = defineOperation({
	name: "versions.delete",
	summary: "Delete versions of a doc or a sheet",
	description: `Deletes versions permanently, with the images that no other version uses and that the current content does not use. Only the owner of the item can do this, or a manager of its shared drive. Use it to remove text that must not stay in the history. The current content does not change. An id that the document does not have changes nothing. Set dry_run to true to get the ids without a change. ${IN_SPACE}`,
	http: { method: "POST", path: "/api/v1/documents/{item_id}/versions/delete" },
	scopes: ["drive.write"],
	callers: ["human", "agent", "service"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({
		space_id: SpaceParam,
		item_id: ItemId,
		version_ids: z.array(DocumentVersionId).min(1).max(VERSION_LIMITS.perCall),
		dry_run: z.boolean().default(false),
	}),
	output: z.object({
		/** The versions that the call deleted, or that it would delete with `dry_run`. */
		deleted_ids: z.array(z.string()),
		dry_run: z.boolean(),
	}),
	errors: ["not_found", "invalid", "conflict"],
});

export const getVersionSettings = defineOperation({
	name: "versions.get_settings",
	summary: "Get the setting of the version history",
	description: `Returns how long the organization keeps the versions of docs and sheets. ${KEEP_TEXT} Each person can read it. Only an owner or an admin changes it, with versions.update_settings.`,
	http: { method: "GET", path: "/api/v1/documents/version-settings" },
	scopes: ["directory.read"],
	callers: ["human"],
	annotations: READ,
	input: z.strictObject({}),
	output: VersionSettings,
	errors: [],
});

export const updateVersionSettings = defineOperation({
	name: "versions.update_settings",
	summary: "Change the setting of the version history",
	description: `Owners and admins only. The credential must hold every human scope, because a sign-in gives a session with every human scope. Changes how long the organization keeps the versions of docs and sheets, and returns the setting. ${KEEP_TEXT} A lower number applies at once: nobody can read an older version, and the server deletes it in ${VERSION_LIMITS.minDays} days. A deleted version does not come back.`,
	http: { method: "POST", path: "/api/v1/documents/version-settings" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({
		max_days: MaxDays.describe(
			`The days that a version stays, from ${VERSION_LIMITS.minDays} to ${VERSION_LIMITS.maxDays}, or null for no time limit. The default is ${VERSION_LIMITS.defaultDays}.`,
		),
	}),
	output: VersionSettings,
	errors: ["invalid"],
});

export const versionsOperations = {
	"versions.list": listDocumentVersions,
	"versions.delete": deleteDocumentVersions,
	"versions.get_settings": getVersionSettings,
	"versions.update_settings": updateVersionSettings,
} as const;
