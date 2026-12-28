import type { DocumentVersion, OperationName } from "@asterra/contracts";
import { documentStub, readVersionSettings, updateVersionSettings, type VersionRecord } from "../collab/index.ts";
import { accept, auditOk, isSharedDriveId, openSpace } from "../drive/index.ts";
import { assertFullCredential, type CallContext, isAdmin } from "../identity/index.ts";
import { audit, type HandlerMap, OperationError } from "../platform/index.ts";

type VersionsOperation = Extract<OperationName, `versions.${string}`>;

function toVersion(record: VersionRecord): DocumentVersion {
	return {
		id: record.id,
		revision: record.revision,
		modified_at: new Date(record.modifiedAt).toISOString(),
		replaced_at: new Date(record.replacedAt).toISOString(),
		authors: record.authors,
		more_authors: record.moreAuthors,
		size: record.size,
	};
}

export const versionsHandlers: Pick<HandlerMap<CallContext>, VersionsOperation> = {
	async "versions.list"(call, input) {
		const opened = await openSpace(call, input.space_id);
		// A viewer gets no version: the text of a version can be text that an editor deleted.
		accept(await opened.space.checkItem(opened.ctx, input.item_id, "editor", ["doc", "sheet"]));
		const { max_days } = await readVersionSettings(call.env.DIRECTORY);
		const versions = await documentStub(call.env, input.item_id).versions(max_days);
		return { versions: versions.map(toVersion), max_days };
	},

	async "versions.delete"(call, input) {
		const opened = await openSpace(call, input.space_id);
		const need = isSharedDriveId(opened.spaceId) ? "manager" : "owner";
		accept(await opened.space.checkItem(opened.ctx, input.item_id, need, ["doc", "sheet"]));
		const deleted = await documentStub(call.env, input.item_id).deleteVersions(input.version_ids, input.dry_run);
		if (!input.dry_run && deleted.length > 0) {
			auditOk(call, opened, "versions.delete", input.item_id, deleted.length);
		}
		return { deleted_ids: deleted, dry_run: input.dry_run };
	},

	async "versions.get_settings"(call) {
		return readVersionSettings(call.env.DIRECTORY);
	},

	async "versions.update_settings"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError(
				"forbidden",
				"Only owners and admins can change the setting of the version history of the organization.",
			);
		}
		// A lower number deletes versions of each person, so the change needs the credential of a sign-in.
		assertFullCredential(call.caller);
		const settings = await updateVersionSettings(call.env.DIRECTORY, input, Date.now());
		audit({
			op: "versions.update_settings",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: "max_days",
			code: settings.max_days === null ? "none" : String(settings.max_days),
			result: "ok",
			requestId: call.requestId,
		});
		return settings;
	},
};
