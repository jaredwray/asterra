// The backup operations of an instance, over REST with an API token of the owner. The routes come from
// packages/contracts/src/backups.ts. The published CLI has no dependency, so it names them here.
import type { Context } from "../context.ts";
import { ApiRefusal, Refusal } from "../errors.ts";

export type Kind = "directory" | "mailbox" | "drive" | "document" | "calendar" | "principal" | "chat_room";

export interface InstanceInfo {
	format_version: number;
	d1_migrations: string[];
	encryption_key_id: string | null;
	kinds: { kind: Kind; restore: "user" | "instance" | "none" }[];
	excluded: { name: string; reason: string }[];
}

export interface ListedObject {
	kind: Kind;
	id: string;
	owner_id: string | null;
	parent: string | null;
	has_children: boolean;
	blob_prefixes: string[];
}

export interface Owner {
	id: string;
	kind: string;
	name: string;
	addresses: string[];
	deleted: boolean;
	/** True when the erase layer erased the data of the deleted principal. An older instance does not send it. */
	erased?: boolean;
}

export interface BlobInfo {
	key: string;
	size: number;
	etag: string;
}

export type BackupRecord = { t: string; [key: string]: unknown };

export interface DdlItem {
	type: string;
	name: string;
	tbl_name: string;
	sql: string;
}

/** The tries of a call: the first try and the retries after a network error, a 5xx or a 429. */
const TRIES = 4;

export class InstanceApi {
	readonly origin: string;
	readonly #token: string;
	readonly #ctx: Pick<Context, "fetch" | "sleep">;
	/** The variable of the token, for the message of a refused token. */
	readonly #tokenName: string;

	constructor(ctx: Pick<Context, "fetch" | "sleep">, origin: string, token: string, tokenName = "ASTERRA_TOKEN") {
		this.#ctx = ctx;
		this.origin = origin.replace(/\/+$/, "");
		this.#token = token;
		this.#tokenName = tokenName;
	}

	/** Waits, with the clock of the context. */
	async wait(ms: number): Promise<void> {
		await this.#ctx.sleep(ms);
	}

	protected async call<T>(method: "GET" | "POST", path: string, input: Record<string, unknown> = {}): Promise<T> {
		let url = `${this.origin}${path}`;
		const init: RequestInit = {
			method,
			headers: { authorization: `Bearer ${this.#token}`, accept: "application/json" },
		};
		if (method === "GET") {
			const query = new URLSearchParams();
			for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value));
			if ([...query.keys()].length > 0) url += `?${query}`;
		} else {
			init.headers = { ...init.headers, "content-type": "application/json" };
			init.body = JSON.stringify(input);
		}
		let lastError = "";
		for (let attempt = 1; attempt <= TRIES; attempt++) {
			let response: Response;
			try {
				response = await this.#ctx.fetch(url, init);
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				if (attempt < TRIES) await this.#ctx.sleep(1000 * 2 ** (attempt - 1));
				continue;
			}
			if (response.ok) return (await response.json()) as T;
			const problem = (await response.json().catch(() => ({}))) as { code?: string; detail?: string; title?: string };
			const detail = problem.detail ?? problem.title ?? response.statusText;
			if (response.status === 429 || response.status >= 500) {
				lastError = `${response.status} ${detail}`;
				if (attempt < TRIES) {
					const retryAfter = Number(response.headers.get("retry-after"));
					await this.#ctx.sleep(
						Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** (attempt - 1),
					);
				}
				continue;
			}
			if (response.status === 401) {
				throw new Refusal(`${this.origin} refused the token (401). Check ${this.#tokenName}.`);
			}
			if (response.status === 403 && this.#tokenName !== "ASTERRA_TOKEN") {
				throw new Refusal(`${this.origin} refused the call (403): ${detail}`);
			}
			if (response.status === 403) {
				throw new Refusal(
					`${this.origin} refused the call (403): ${detail} The token must be a token of the owner with the scope backups.read (backups.restore for a restore).`,
				);
			}
			throw new ApiRefusal(
				`${method} ${path} failed (${response.status} ${problem.code ?? ""}): ${detail}`,
				response.status,
				problem.code,
			);
		}
		throw new Refusal(`${method} ${path} failed after ${TRIES} tries: ${lastError}`);
	}

	instance(): Promise<InstanceInfo> {
		return this.call("GET", "/api/v1/backups/instance");
	}

	undeletePrincipal(input: { principal_id: string; primary_address: string; aliases: string[] }) {
		return this.call<{ principal_id: string; undeleted: boolean }>(
			"POST",
			`/api/v1/backups/principals/${encodeURIComponent(input.principal_id)}/undelete`,
			{ primary_address: input.primary_address, aliases: input.aliases },
		);
	}

	listObjects(input: { cursor?: string; parent?: string; principal_id?: string; object_id?: string }) {
		return this.call<{ objects: ListedObject[]; owners: Owner[]; next_cursor: string | null }>(
			"GET",
			"/api/v1/backups/objects",
			input,
		);
	}

	exportObject(input: {
		kind: Kind;
		id: string;
		cursor?: string;
		max_bytes?: number;
		allow_changes?: boolean;
		idempotency_key?: string;
	}) {
		return this.call<{ records: BackupRecord[]; next_cursor: string | null }>(
			"POST",
			"/api/v1/backups/objects/export",
			input,
		);
	}

	listBlobs(input: { prefix: string; cursor?: string }) {
		return this.call<{ blobs: BlobInfo[]; next_cursor: string | null }>("GET", "/api/v1/backups/blobs", input);
	}

	readBlob(input: { key: string; offset: number; length?: number; etag?: string }) {
		return this.call<{ size: number; etag: string; content_base64: string }>(
			"GET",
			"/api/v1/backups/blobs/content",
			input,
		);
	}

	restoreBegin(input: {
		kind: Kind;
		id: string;
		snapshot_id: string;
		schema_version: number;
		ddl: DdlItem[];
		drive_id?: string;
	}) {
		return this.call<{ restore_id: string }>("POST", "/api/v1/backups/restores", input);
	}

	restoreRows(input: { restore_id: string; kind: Kind; id: string; seq: number; records: BackupRecord[] }) {
		return this.call<{ accepted_seq: number }>(
			"POST",
			`/api/v1/backups/restores/${encodeURIComponent(input.restore_id)}/rows`,
			input,
		);
	}

	restoreCommit(input: { restore_id: string; kind: Kind; id: string; drive_id?: string }) {
		return this.call<{
			tables: Record<string, number>;
			orphan_rows: number;
			schema_version: number;
			already_committed: boolean;
		}>("POST", `/api/v1/backups/restores/${encodeURIComponent(input.restore_id)}/commit`, input);
	}

	writeBlob(input: {
		key: string;
		content_base64: string;
		drive_id?: string;
		upload_id?: string;
		part_number?: number;
		complete?: { part_number: number; etag: string }[];
	}) {
		return this.call<{ key: string; size: number; upload_id: string | null; etag: string | null }>(
			"POST",
			"/api/v1/backups/blobs",
			input,
		);
	}
}

export interface RebuildStatus extends InstanceInfo {
	directory: "empty" | "has_accounts";
	rebuild: { snapshot_id: string; state: "staging" | "committed"; committed_at: string | null } | null;
}

export interface CommitResult {
	tables: Record<string, number>;
	orphan_rows: number;
	schema_version: number;
	already_committed: boolean;
}

/**
 * The routes of the rebuild of a lost instance, with the SETUP_TOKEN of the new instance. They work only while its
 * directory has no account. The routes come from packages/contracts/src/backups.ts (`Rebuild*`).
 */
export class SetupApi extends InstanceApi {
	constructor(ctx: Pick<Context, "fetch" | "sleep">, origin: string, setupToken: string) {
		super(ctx, origin, setupToken, "ASTERRA_SETUP_TOKEN");
	}

	status(): Promise<RebuildStatus> {
		return this.call("GET", "/auth/setup/rebuild");
	}

	begin(input: {
		kind: Kind;
		id: string;
		snapshot_id: string;
		source: string;
		schema_version: number;
		ddl: DdlItem[];
		drive_id?: string;
		d1_migrations?: string[];
	}) {
		return this.call<{ restore_id: string; already_restored: boolean }>("POST", "/auth/setup/rebuild/objects", input);
	}

	rows(restoreId: string, input: { kind: Kind; id: string; seq: number; records: BackupRecord[] }) {
		return this.call<{ accepted_seq: number }>(
			"POST",
			`/auth/setup/rebuild/objects/${encodeURIComponent(restoreId)}/rows`,
			input,
		);
	}

	commit(
		restoreId: string,
		input: {
			kind: Kind;
			id: string;
			drive_id?: string;
			encryption_key_id?: string | null;
			lost_sealed_secrets?: boolean;
		},
	) {
		return this.call<CommitResult & { revoked_tokens: number; cleared_two_step: number }>(
			"POST",
			`/auth/setup/rebuild/objects/${encodeURIComponent(restoreId)}/commit`,
			input,
		);
	}

	/** The blobs of the new instance under a prefix, with their sizes. */
	blobs(input: { prefix: string; cursor?: string }) {
		return this.call<{ blobs: { key: string; size: number }[]; next_cursor: string | null }>(
			"GET",
			"/auth/setup/rebuild/blobs",
			input,
		);
	}

	putBlob(input: {
		key: string;
		content_base64: string;
		upload_id?: string;
		part_number?: number;
		complete?: { part_number: number; etag: string }[];
	}) {
		return this.call<{ key: string; size: number; upload_id: string | null; etag: string | null }>(
			"POST",
			"/auth/setup/rebuild/blobs",
			input,
		);
	}
}
