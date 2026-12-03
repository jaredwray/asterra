// The delivery log of Admin › Webhooks: one short row for each POST of the webhook consumer, in D1
// `webhook_deliveries`. A capture also stores the bodies, for `WEBHOOK_LOG_LIMITS.bodyHours`. Owners and admins read
// it with `webhooks.admin_list_deliveries`.
import {
	type AdminWebhookEndpoint,
	WEBHOOK_LOG_LIMITS,
	type WebhookDelivery,
	type WebhookDeliveryStatus,
} from "@asterra/contracts";
import { log } from "../platform/index.ts";
import { readLogPolicy } from "./log-settings.ts";
import type { EndpointRow, SubscriptionRow } from "./store.ts";
import { adminUrl } from "./url.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The rows that one statement of the cleanup removes, and the most statements in one run. */
const PRUNE_BATCH = 1000;
const PRUNE_ROUNDS = 20;

/** What one call of the POST gave. The status of the answer decides the result, never the read of the body. */
export interface PostOutcome {
	/** `ok`, `gone`, or the code of the failure (`http_<status>`, `redirect`, `timeout`, `network`, `secret_unreadable`). */
	result: string;
	/** The `webhook-id` header. */
	webhookId: string;
	requestBody: string;
	/** Null when no answer came. */
	responseStatus: number | null;
	/** Null when no answer came. The secrets of the endpoint are redacted. */
	responseBody: string | null;
	responseTruncated: boolean;
	/** Null when no request went out. */
	durationMs: number | null;
}

interface DeliveryLogRow {
	seq: number;
	sent_at: number;
	endpoint_id: string;
	url: string;
	label: string;
	protocol: "webhook" | "mcp_events";
	subscription_id: string;
	created_by: string;
	target_id: string;
	event_type: string;
	webhook_id: string;
	attempt: number;
	status: WebhookDeliveryStatus;
	error: string | null;
	response_status: number | null;
	response_body: string | null;
	response_truncated: number;
	duration_ms: number | null;
	request_body: string | null;
	captured: number;
	body_expires_at: number | null;
}

const LOG_COLUMNS = `seq, sent_at, endpoint_id, url, label, protocol, subscription_id, created_by, target_id, event_type,
	webhook_id, attempt, status, error, response_status, response_body, response_truncated, duration_ms, request_body,
	captured, body_expires_at`;

/**
 * Writes one row for one POST. `keep`: a capture stores the bodies, until `WEBHOOK_LOG_LIMITS.bodyHours` from now.
 * Else the row has no bodies. A failure writes a warning and does not throw: the consumer must not run the job
 * again, because the receiver would get a second POST.
 */
export async function insertDelivery(
	db: D1Database,
	endpoint: EndpointRow,
	subscription: SubscriptionRow,
	attempt: number,
	status: WebhookDeliveryStatus,
	outcome: PostOutcome,
	keep: boolean,
): Promise<void> {
	const now = Date.now();
	try {
		await db
			.prepare(
				`INSERT INTO webhook_deliveries (sent_at, endpoint_id, url, label, protocol, subscription_id, created_by,
				target_id, event_type, webhook_id, attempt, status, error, response_status, response_body, response_truncated,
				duration_ms, request_body, captured, body_expires_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				now,
				endpoint.id,
				adminUrl(endpoint.url),
				endpoint.label,
				endpoint.protocol,
				subscription.id,
				endpoint.created_by,
				subscription.target_id,
				subscription.event_type,
				outcome.webhookId,
				attempt,
				status,
				outcome.result === "ok" ? null : outcome.result,
				outcome.responseStatus,
				keep ? outcome.responseBody : null,
				keep && outcome.responseTruncated ? 1 : 0,
				outcome.durationMs,
				keep ? outcome.requestBody : null,
				keep ? 1 : 0,
				keep ? now + WEBHOOK_LOG_LIMITS.bodyHours * HOUR_MS : null,
			)
			.run();
	} catch (error) {
		log("warn", "webhook delivery log: the row was not written", {
			subscriptionId: subscription.id,
			webhookId: outcome.webhookId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** A row as a list shows it. Bodies after their end never show, also before the cleanup removes them. */
function toDelivery(row: DeliveryLogRow, now: number): WebhookDelivery {
	const bodies = row.body_expires_at !== null && row.body_expires_at > now;
	return {
		id: row.seq,
		sent_at: new Date(row.sent_at).toISOString(),
		endpoint_id: row.endpoint_id,
		url: row.url,
		label: row.label,
		protocol: row.protocol,
		subscription_id: row.subscription_id,
		created_by: row.created_by,
		target_id: row.target_id,
		event: row.event_type,
		webhook_id: row.webhook_id,
		attempt: row.attempt,
		status: row.status,
		error: row.error,
		response_status: row.response_status,
		response_body: bodies ? row.response_body : null,
		response_truncated: bodies && row.response_truncated === 1,
		duration_ms: row.duration_ms,
		request_body: bodies ? row.request_body : null,
		captured: row.captured === 1,
		bodies_expire_at: bodies ? new Date(row.body_expires_at as number).toISOString() : null,
		untrusted: true,
	};
}

/**
 * One page of the log, newest first, from the rows of the last `retentionDays` days: none when the log is off.
 * `principalId` matches the creator of the endpoint or the target of the subscription. Each side uses its own index,
 * so the query is a union of two short selects, not a scan with OR. `after` keeps only the rows with a larger id,
 * for a live view. `before` is the position of a page. The two can go together.
 */
export async function listDeliveries(
	db: D1Database,
	filter: {
		principalId: string | null;
		endpointId: string | null;
		after: number | null;
		before: number | null;
		limit: number;
		retentionDays: number;
	},
	now: number,
): Promise<{ deliveries: WebhookDelivery[]; next: number | null }> {
	if (filter.retentionDays === 0) return { deliveries: [], next: null };
	const where = ["sent_at >= ?"];
	const values: (string | number)[] = [now - filter.retentionDays * DAY_MS];
	if (filter.after !== null) {
		where.push("seq > ?");
		values.push(filter.after);
	}
	if (filter.before !== null) {
		where.push("seq < ?");
		values.push(filter.before);
	}
	if (filter.endpointId !== null) {
		where.push("endpoint_id = ?");
		values.push(filter.endpointId);
	}
	// The SQL text has only fixed fragments. Each value, also the limit, is a bind.
	const take = filter.limit + 1;
	const select = (extra: string | null) =>
		`SELECT ${LOG_COLUMNS} FROM webhook_deliveries WHERE ${[...where, ...(extra ? [extra] : [])].join(" AND ")}
		ORDER BY seq DESC LIMIT ?`;
	let sql: string;
	let binds: (string | number)[];
	if (filter.principalId === null) {
		sql = select(null);
		binds = [...values, take];
	} else {
		sql = `SELECT * FROM (${select("created_by = ?")}) UNION SELECT * FROM (${select("target_id = ?")})
			ORDER BY seq DESC LIMIT ?`;
		binds = [...values, filter.principalId, take, ...values, filter.principalId, take, take];
	}
	const { results } = await db
		.prepare(sql)
		.bind(...binds)
		.all<DeliveryLogRow>();
	const page = results.slice(0, filter.limit);
	const last = page.at(-1);
	return {
		deliveries: page.map((row) => toDelivery(row, now)),
		next: results.length > filter.limit && last ? last.seq : null,
	};
}

interface AdminEndpointRow {
	id: string;
	url: string;
	label: string;
	protocol: "webhook" | "mcp_events";
	created_by: string;
	status: "active" | "disabled";
	disabled_reason: AdminWebhookEndpoint["disabled_reason"];
	consecutive_failures: number;
	last_delivery_at: string | null;
	last_failure_at: string | null;
	last_error: string | null;
	created_at: string;
}

/**
 * One page of the endpoints of the organization, newest first. `principalId` matches the creator, or a target of a
 * subscription of the endpoint. The cursor is the `created_at` and the id of the last endpoint of the page.
 */
export async function listAdminEndpoints(
	db: D1Database,
	filter: { principalId: string | null; after: [string, string] | null; limit: number },
): Promise<{ endpoints: AdminWebhookEndpoint[]; next: [string, string] | null }> {
	// The SQL text has only fixed fragments. Each value, also the limit, is a bind.
	const where: string[] = [];
	const binds: (string | number)[] = [];
	if (filter.principalId !== null) {
		where.push("(created_by = ? OR id IN (SELECT endpoint_id FROM webhook_subscriptions WHERE target_id = ?))");
		binds.push(filter.principalId, filter.principalId);
	}
	if (filter.after !== null) {
		where.push("(created_at < ? OR (created_at = ? AND id < ?))");
		binds.push(filter.after[0], filter.after[0], filter.after[1]);
	}
	const { results } = await db
		.prepare(
			`SELECT id, url, label, protocol, created_by, status, disabled_reason, consecutive_failures, last_delivery_at,
			last_failure_at, last_error, created_at FROM webhook_endpoints
			${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
			ORDER BY created_at DESC, id DESC LIMIT ?`,
		)
		.bind(...binds, filter.limit + 1)
		.all<AdminEndpointRow>();
	const page = results.slice(0, filter.limit);
	const last = page.at(-1);
	return {
		endpoints: page.map((row) => ({ ...row, url: adminUrl(row.url) })),
		next: results.length > filter.limit && last ? [last.created_at, last.id] : null,
	};
}

/**
 * The hourly cleanup of the log, in three steps. Each step uses short statements and a limited number of them: the
 * next run continues.
 *
 * 1. It removes the bodies whose end passed. The row stays, with `captured`.
 * 2. It removes the rows older than the days of the settings. With 0 days (the log is off), it removes each row.
 * 3. It removes the oldest rows above `WEBHOOK_LOG_LIMITS.rows`.
 *
 * A failed read of the settings throws, and the next run tries again. Returns the removed rows and bodies.
 */
export async function pruneDeliveries(db: D1Database, now: number): Promise<{ rows: number; bodies: number }> {
	const policy = await readLogPolicy(db, now);
	let bodies = 0;
	for (let round = 0; round < PRUNE_ROUNDS; round++) {
		const result = await db
			.prepare(
				`UPDATE webhook_deliveries SET request_body = NULL, response_body = NULL, response_truncated = 0,
				body_expires_at = NULL WHERE seq IN (SELECT seq FROM webhook_deliveries
				WHERE body_expires_at IS NOT NULL AND body_expires_at <= ? ORDER BY body_expires_at LIMIT ${PRUNE_BATCH})`,
			)
			.bind(now)
			.run();
		const changes = result.meta.changes ?? 0;
		bodies += changes;
		if (changes < PRUNE_BATCH) break;
	}
	const cutoff = now - policy.retentionDays * DAY_MS;
	let removed = 0;
	for (let round = 0; round < PRUNE_ROUNDS; round++) {
		const result = await db
			.prepare(
				// The inner select reads the oldest rows only, so a run with nothing to remove reads one short page.
				`DELETE FROM webhook_deliveries WHERE seq IN
				(SELECT seq FROM webhook_deliveries ORDER BY seq LIMIT ${PRUNE_BATCH}) AND sent_at < ?`,
			)
			.bind(cutoff)
			.run();
		const changes = result.meta.changes ?? 0;
		removed += changes;
		if (changes < PRUNE_BATCH) break;
	}
	// The rows above the cap: the newest `rows` rows stay. The limit counts the rows that exist, not the values of
	// `seq`, because directory.delete_principal leaves gaps. One read finds the last row to remove. Then the same
	// bound as above applies: the oldest rows first, in short statements.
	const over = await db
		.prepare("SELECT seq FROM webhook_deliveries ORDER BY seq DESC LIMIT 1 OFFSET ?")
		.bind(WEBHOOK_LOG_LIMITS.rows)
		.first<{ seq: number }>();
	for (let round = 0; over !== null && round < PRUNE_ROUNDS; round++) {
		const result = await db
			.prepare(
				`DELETE FROM webhook_deliveries WHERE seq IN
				(SELECT seq FROM webhook_deliveries ORDER BY seq LIMIT ${PRUNE_BATCH}) AND seq <= ?`,
			)
			.bind(over.seq)
			.run();
		const changes = result.meta.changes ?? 0;
		removed += changes;
		if (changes < PRUNE_BATCH) break;
	}
	return { rows: removed, bodies };
}
