// The settings of the delivery log: one row in D1 `webhook_log_settings` (migration 0049). An owner or an admin
// sets the days of the log and starts a capture in Admin › Webhooks. The consumer reads the row once for each queue
// batch, in the same D1 batch as the count of the legacy rows, so a POST has no added read.
import {
	WEBHOOK_LOG_LIMITS,
	type WebhookCaptureMinutes,
	type WebhookLogDays,
	type WebhookLogSettings,
} from "@asterra/contracts";
import type { EndpointRow, SubscriptionRow } from "./store.ts";

type CaptureScope = "all" | "principal" | "endpoint";

interface SettingsRow {
	retention_days: number;
	capture_until: number | null;
	capture_started_at: number | null;
	capture_started_by: string | null;
	capture_scope: CaptureScope | null;
	capture_scope_id: string | null;
}

/** What the consumer and the cleanup need: the days of the log, and the capture that runs at the time of the read. */
export interface LogPolicy {
	retentionDays: number;
	capture: { until: number; scope: CaptureScope; scopeId: string | null } | null;
}

/** The policy when the settings do not read: the default days, and never a capture. */
export const FALLBACK_POLICY: LogPolicy = { retentionDays: WEBHOOK_LOG_LIMITS.defaultDays, capture: null };

const COLUMNS =
	"retention_days, capture_until, capture_started_at, capture_started_by, capture_scope, capture_scope_id";

/** The read of the row, for a D1 batch. */
export function logSettingsStatement(db: D1Database): D1PreparedStatement {
	return db.prepare(`SELECT ${COLUMNS} FROM webhook_log_settings WHERE id = 1`);
}

/** The policy of the row. A missing row reads as the defaults. A capture that ended reads as no capture. */
export function toLogPolicy(row: SettingsRow | null, now: number): LogPolicy {
	const retentionDays = row?.retention_days ?? WEBHOOK_LOG_LIMITS.defaultDays;
	const running =
		row !== null &&
		retentionDays > 0 &&
		row.capture_until !== null &&
		row.capture_scope !== null &&
		row.capture_until > now;
	return {
		retentionDays,
		capture: running
			? { until: row.capture_until as number, scope: row.capture_scope as CaptureScope, scopeId: row.capture_scope_id }
			: null,
	};
}

function toSettings(row: SettingsRow | null, now: number): WebhookLogSettings {
	const policy = toLogPolicy(row, now);
	const capture = policy.capture;
	return {
		retention_days: policy.retentionDays,
		capture:
			capture === null || row === null
				? null
				: {
						principal_id: capture.scope === "principal" ? capture.scopeId : null,
						endpoint_id: capture.scope === "endpoint" ? capture.scopeId : null,
						started_at: new Date(row.capture_started_at ?? capture.until).toISOString(),
						started_by: row.capture_started_by ?? "",
						until: new Date(capture.until).toISOString(),
					},
	};
}

/** Reads the settings. A failure of D1 throws. */
export async function readLogSettings(db: D1Database, now: number): Promise<WebhookLogSettings> {
	return toSettings(await logSettingsStatement(db).first<SettingsRow>(), now);
}

/** Reads the policy, for a list or the cleanup. A failure of D1 throws. */
export async function readLogPolicy(db: D1Database, now: number): Promise<LogPolicy> {
	return toLogPolicy(await logSettingsStatement(db).first<SettingsRow>(), now);
}

/** Sets the days of the log. 0 also stops a capture, in the same statement. */
export async function updateRetention(db: D1Database, days: WebhookLogDays, now: number): Promise<WebhookLogSettings> {
	const row = await db
		.prepare(
			`INSERT INTO webhook_log_settings (id, retention_days, updated_at) VALUES (1, ?1, ?2)
			ON CONFLICT (id) DO UPDATE SET
				retention_days = ?1,
				capture_until = CASE WHEN ?1 = 0 THEN NULL ELSE capture_until END,
				capture_started_at = CASE WHEN ?1 = 0 THEN NULL ELSE capture_started_at END,
				capture_started_by = CASE WHEN ?1 = 0 THEN NULL ELSE capture_started_by END,
				capture_scope = CASE WHEN ?1 = 0 THEN NULL ELSE capture_scope END,
				capture_scope_id = CASE WHEN ?1 = 0 THEN NULL ELSE capture_scope_id END,
				updated_at = ?2
			RETURNING ${COLUMNS}`,
		)
		.bind(days, now)
		.first<SettingsRow>();
	return toSettings(row, now);
}

/**
 * Starts a capture, and replaces a capture that runs. Null when the log is off: the condition is in the statement,
 * so a change to off at the same time cannot leave a capture.
 */
export async function startCapture(
	db: D1Database,
	capture: { principalId: string | null; endpointId: string | null; minutes: WebhookCaptureMinutes; startedBy: string },
	now: number,
): Promise<WebhookLogSettings | null> {
	const scope: CaptureScope =
		capture.endpointId !== null ? "endpoint" : capture.principalId !== null ? "principal" : "all";
	const row = await db
		.prepare(
			`INSERT INTO webhook_log_settings (id, capture_until, capture_started_at, capture_started_by, capture_scope,
				capture_scope_id, updated_at) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?2)
			ON CONFLICT (id) DO UPDATE SET
				capture_until = ?1, capture_started_at = ?2, capture_started_by = ?3, capture_scope = ?4,
				capture_scope_id = ?5, updated_at = ?2
			WHERE retention_days > 0
			RETURNING ${COLUMNS}`,
		)
		.bind(now + capture.minutes * 60_000, now, capture.startedBy, scope, capture.endpointId ?? capture.principalId)
		.first<SettingsRow>();
	return row === null ? null : toSettings(row, now);
}

/** Stops the capture that runs. The bodies that it stored stay until their end. */
export async function stopCapture(db: D1Database, now: number): Promise<WebhookLogSettings> {
	const row = await db
		.prepare(
			`UPDATE webhook_log_settings SET capture_until = NULL, capture_started_at = NULL, capture_started_by = NULL,
				capture_scope = NULL, capture_scope_id = NULL, updated_at = ?1
			WHERE id = 1 RETURNING ${COLUMNS}`,
		)
		.bind(now)
		.first<SettingsRow>();
	return toSettings(row, now);
}

/**
 * True when a capture stores the bodies of this POST: the log is on, a capture runs at `now`, and the POST is in its
 * scope. `principal` matches the creator of the endpoint or the target of the subscription, as the list filter does.
 */
export function capturesBodies(
	policy: LogPolicy,
	endpoint: Pick<EndpointRow, "id" | "created_by">,
	subscription: Pick<SubscriptionRow, "target_id">,
	now: number,
): boolean {
	const capture = policy.capture;
	if (policy.retentionDays === 0 || capture === null || capture.until <= now) return false;
	if (capture.scope === "all") return true;
	if (capture.scope === "endpoint") return endpoint.id === capture.scopeId;
	return endpoint.created_by === capture.scopeId || subscription.target_id === capture.scopeId;
}
