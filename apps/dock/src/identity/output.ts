import type { ApiKey, Principal } from "@asterra/contracts";
import { type ApiKeyRecord, keyExpired, type PrincipalRecord } from "./store.ts";
import { readCommentSettings } from "./suggestions.ts";

/** The kind of a principal in the directory and in `account.whoami`: a service account is `service`. */
export function principalKindOf(record: Pick<PrincipalRecord, "kind" | "service">): Principal["kind"] {
	return record.service ? "service" : record.kind;
}

/** The default of the organization for `suggestion_accept`. It makes no read when no record needs the default. */
export async function agentsAcceptFor(db: D1Database, records: readonly PrincipalRecord[]): Promise<boolean> {
	const needed = records.some((record) => record.kind === "agent" && record.accept_suggestions === null);
	return needed && (await readCommentSettings(db)).agents_accept;
}

/** One principal for the output of an operation. */
export async function principalOutput(db: D1Database, record: PrincipalRecord): Promise<Principal> {
	return toPrincipalOutput(record, await agentsAcceptFor(db, [record]));
}

/** `agentsAccept` is the result of `agentsAcceptFor` for the record. */
export function toPrincipalOutput(record: PrincipalRecord, agentsAccept: boolean): Principal {
	const { accept_suggestions: accept } = record;
	return {
		id: record.id,
		kind: principalKindOf(record),
		display_name: record.display_name,
		address: record.address,
		org_role: record.org_role,
		sponsor_id: record.sponsor_id,
		outbound_policy:
			record.kind === "agent" && record.outbound_mode
				? { mode: record.outbound_mode, allowlist: record.outbound_allowlist }
				: null,
		mail_approval:
			record.kind === "agent"
				? {
						requires_approval: record.mail_approval,
						approved_recipients: record.approved_recipients,
						auto_cc: record.auto_cc,
					}
				: null,
		suggestion_accept:
			record.kind === "agent"
				? { setting: accept === null ? "default" : accept ? "on" : "off", allowed: accept ?? agentsAccept }
				: null,
		created_at: record.created_at,
		archived_at: record.archived_at,
		description: record.description,
		created_by: record.created_by,
	};
}

/**
 * `owner` is the principal of the token. A token of an agent or a service account only proves its identity, so it
 * shows no scopes: the memberships and the account scopes of the agent decide what it can do.
 */
export function toApiKeyOutput(record: ApiKeyRecord, owner: Pick<PrincipalRecord, "kind">): ApiKey {
	return {
		id: record.id,
		principal_id: record.principal_id,
		label: record.label,
		description: record.description,
		scopes: owner.kind === "agent" ? [] : record.scopes,
		created_by: record.created_by,
		created_at: record.created_at,
		last_used_at: record.last_used_at,
		expires_at: record.expires_at,
		expired: keyExpired(record),
		revoked: record.revoked_at !== null,
		revoked_at: record.revoked_at,
		revoked_by: record.revoked_by,
		rotated_at: record.rotated_at,
		rotated_by: record.rotated_by,
		previous_secret_expires_at:
			record.prev_expires_at !== null && Date.parse(record.prev_expires_at) > Date.now() && record.revoked_at === null
				? record.prev_expires_at
				: null,
	};
}
