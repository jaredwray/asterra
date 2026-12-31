import { type GeneralRole, SHARED_DRIVE_ROLES, type SharedDriveRole } from "@asterra/contracts";

// Reads of the index of the shared drives in D1 (`shared_drives`, `shared_drive_members`). Each
// `DriveSpaceDO` of a shared drive writes its own rows. The index is a copy for the lists, and it tells
// which ids are live shared drives. The drive object decides each access.

export interface SharedDriveRow {
	id: string;
	name: string;
	name_key: string;
	created_at: number;
	member_count: number;
	/** The role of the principal: the higher of its member role and `everyone_role`, when the drive is open to its kind. */
	role: SharedDriveRole | null;
	/** The role of each person of the organization, or null. */
	everyone_role: GeneralRole | null;
	/** 1 when each agent also has that role. */
	open_to_agents: number;
	/** 1 when each service account also has that role. */
	open_to_service_accounts: number;
}

/** The ids from the list that are not a live shared drive: no row in the index, or a deleted drive. */
export async function unknownSharedDriveIds(db: D1Database, ids: readonly string[]): Promise<string[]> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) return [];
	const { results } = await db
		.prepare(
			"SELECT d.id FROM shared_drives d JOIN json_each(?) wanted ON wanted.value = d.id WHERE d.deleted_at IS NULL",
		)
		.bind(JSON.stringify(unique))
		.all<{ id: string }>();
	const live = new Set(results.map((row) => row.id));
	return unique.filter((id) => !live.has(id));
}

/** The state of one shared drive in the index: `live`, `deleted`, or null when the index has no row. */
export async function sharedDriveState(db: D1Database, id: string): Promise<"live" | "deleted" | null> {
	const row = await db
		.prepare("SELECT deleted_at FROM shared_drives WHERE id = ?")
		.bind(id)
		.first<{ deleted_at: number | null }>();
	return row === null ? null : row.deleted_at === null ? "live" : "deleted";
}

/**
 * The service accounts that the index has as members of a shared drive. A delete of the drive reads them
 * first, for the activity log of each account.
 */
export async function serviceMembersOfDrive(db: D1Database, driveId: string): Promise<string[]> {
	const { results } = await db
		.prepare(
			`SELECT m.principal_id FROM shared_drive_members m JOIN principals p ON p.id = m.principal_id
			WHERE m.drive_id = ? AND p.service = 1 AND p.deleted_at IS NULL`,
		)
		.bind(driveId)
		.all<{ principal_id: string }>();
	return results.map((row) => row.principal_id);
}

/** True for a row `d` of `shared_drives` that is open to the kind of accounts in `?6`. */
const OPEN_TO_KIND = `(d.everyone_role IS NOT NULL AND (?6 = 'human' OR (?6 = 'agent' AND d.open_to_agents = 1)
	OR (?6 = 'service' AND d.open_to_service_accounts = 1)))`;

/** The place of a role in the order from the least to the most, as SQL. */
const rankOf = (column: string): string =>
	`(CASE ${column} ${SHARED_DRIVE_ROLES.map((role, index) => `WHEN '${role}' THEN ${-index}`).join(" ")} END)`;

/**
 * One page of shared drives, in the order of their names: the drives that the principal is a member of and the
 * drives that are open to its kind, or each drive with `all`. The member count leaves out the principals that the
 * directory deleted. `after` is the name key and the id of the last drive of the page before.
 */
export async function listSharedDriveRows(
	db: D1Database,
	principal: { id: string; kind: "human" | "agent" | "service" },
	input: { all: boolean; after: [string, string] | null; limit: number },
): Promise<SharedDriveRow[]> {
	const { results } = await db
		.prepare(
			`SELECT d.id, d.name, d.name_key, d.created_at, d.everyone_role, d.open_to_agents, d.open_to_service_accounts,
				CASE WHEN ${OPEN_TO_KIND} AND (m.role IS NULL OR ${rankOf("d.everyone_role")} > ${rankOf("m.role")})
					THEN d.everyone_role ELSE m.role END AS role,
				(SELECT COUNT(*) FROM shared_drive_members c JOIN principals p ON p.id = c.principal_id
					WHERE c.drive_id = d.id AND p.deleted_at IS NULL) AS member_count
			FROM shared_drives d
			LEFT JOIN shared_drive_members m ON m.drive_id = d.id AND m.principal_id = ?1
			WHERE d.deleted_at IS NULL
				AND (?2 = 1 OR m.role IS NOT NULL OR ${OPEN_TO_KIND})
				AND (?3 IS NULL OR d.name_key > ?3 OR (d.name_key = ?3 AND d.id > ?4))
			ORDER BY d.name_key, d.id LIMIT ?5`,
		)
		.bind(
			principal.id,
			input.all ? 1 : 0,
			input.after?.[0] ?? null,
			input.after?.[1] ?? null,
			input.limit,
			principal.kind,
		)
		.all<SharedDriveRow>();
	return results;
}

/**
 * The live shared drives that a principal is a member of, with its role, in the order of their names.
 * The access view of a service account reads it. The index is a copy, so the drive object still decides
 * each access.
 */
export async function sharedDrivesOfPrincipal(
	db: D1Database,
	principalId: string,
): Promise<{ id: string; name: string; role: SharedDriveRole }[]> {
	const { results } = await db
		.prepare(
			`SELECT d.id, d.name, m.role FROM shared_drive_members m
			JOIN shared_drives d ON d.id = m.drive_id AND d.deleted_at IS NULL
			WHERE m.principal_id = ? ORDER BY d.name_key, d.id`,
		)
		.bind(principalId)
		.all<{ id: string; name: string; role: SharedDriveRole }>();
	return results;
}
