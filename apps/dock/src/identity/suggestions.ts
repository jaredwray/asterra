import type { AgentSuggestions, CommentSettings } from "@asterra/contracts";
import { OperationError } from "../platform/index.ts";

// The setting that lets an agent or a service account accept suggestions in docs (migration 0071). The organization has
// a default, in the one row of the D1 table `comment_settings`. Each agent has a value of its own, or uses the default.
// Only a person changes the two.

/** Reads the default of the organization. A missing row is off. A failure of D1 throws. */
export async function readCommentSettings(db: D1Database): Promise<CommentSettings> {
	const agentsAccept = await db
		.prepare("SELECT agents_accept FROM comment_settings WHERE id = 1")
		.first<number>("agents_accept");
	return { agents_accept: agentsAccept === 1 };
}

/** Writes the default of the organization. Returns the setting after the write. */
export async function updateCommentSettings(
	db: D1Database,
	change: CommentSettings,
	now: number,
): Promise<CommentSettings> {
	await db
		.prepare(
			`INSERT INTO comment_settings (id, agents_accept, updated_at) VALUES (1, ?1, ?2)
			ON CONFLICT (id) DO UPDATE SET agents_accept = ?1, updated_at = ?2`,
		)
		.bind(change.agents_accept ? 1 : 0, now)
		.run();
	return { agents_accept: change.agents_accept };
}

/** Writes the value of an agent or a service account. Returns false when no agent has that id. */
export async function updateAgentSuggestions(
	db: D1Database,
	id: string,
	setting: AgentSuggestions["setting"],
): Promise<boolean> {
	const result = await db
		.prepare("UPDATE principals SET accept_suggestions = ?2 WHERE id = ?1 AND kind = 'agent' AND deleted_at IS NULL")
		.bind(id, setting === "default" ? null : setting === "on" ? 1 : 0)
		.run();
	return result.meta.changes === 1;
}

/** Throws when the setting does not let this agent accept a suggestion now, and when nobody can read the setting. */
export async function assertAcceptsSuggestions(db: D1Database, agentId: string): Promise<void> {
	let allowed: number | null;
	try {
		allowed = await db
			.prepare(
				`SELECT COALESCE(accept_suggestions, (SELECT agents_accept FROM comment_settings WHERE id = 1)) AS allowed
				FROM principals WHERE id = ? AND kind = 'agent'`,
			)
			.bind(agentId)
			.first<number>("allowed");
	} catch {
		throw new OperationError(
			"unavailable",
			"The setting that lets an agent accept suggestions did not load. Nothing changed. Try again.",
		);
	}
	if (allowed === 1) return;
	throw new OperationError(
		"forbidden",
		"The setting of this account does not let it accept suggestions. Its sponsor, an owner or an admin can turn it on: directory.update_agent_suggestions. Reply in the thread to ask a person to accept the suggestion.",
	);
}
