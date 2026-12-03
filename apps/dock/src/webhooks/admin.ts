// The operations of Admin › Webhooks: the delivery log, its settings and its capture, and the endpoints of the
// organization, for owners and admins.
import { WEBHOOK_LOG_LIMITS, type WebhookCaptureMinutes, type WebhookLogDays } from "@asterra/contracts";
import { type CallContext, isAdmin } from "../identity/index.ts";
import { audit, decodeCursor, encodeCursor, type HandlerMap, OperationError } from "../platform/index.ts";
import { adoptLegacyWebhooks } from "./legacy.ts";
import { listAdminEndpoints, listDeliveries } from "./log.ts";
import { readLogPolicy, readLogSettings, startCapture, stopCapture, updateRetention } from "./log-settings.ts";

type AdminWebhookOperation =
	| "webhooks.admin_list_deliveries"
	| "webhooks.admin_list_endpoints"
	| "webhooks.get_log_settings"
	| "webhooks.update_log_settings"
	| "webhooks.start_capture"
	| "webhooks.stop_capture";

/** Only an owner or an admin reads the webhooks of the organization. Never an agent or a service account. */
function requireAdmin(call: CallContext, action: string): void {
	if (!isAdmin(call.caller)) throw new OperationError("forbidden", `Only owners and admins can ${action}.`);
}

function badCursor(): never {
	throw new OperationError("invalid", "The cursor is not valid. Use next_cursor from the last page.");
}

/** The audit line of a change to the delivery log. */
function auditLog(call: CallContext, op: string, target: string, code?: string): void {
	audit({
		op,
		actor: call.caller.id,
		actorKind: call.caller.kind,
		credential: call.caller.credential,
		target,
		...(code === undefined ? {} : { code }),
		result: "ok",
		requestId: call.requestId,
	});
}

export const adminWebhookHandlers: Pick<HandlerMap<CallContext>, AdminWebhookOperation> = {
	async "webhooks.admin_list_deliveries"(call, input) {
		requireAdmin(call, "read the webhook deliveries");
		const before = input.cursor === undefined ? null : decodeCursor<[number]>(input.cursor, ["number"]);
		if (input.cursor !== undefined && before === null) badCursor();
		const now = Date.now();
		const policy = await readLogPolicy(call.env.DIRECTORY, now);
		const page = await listDeliveries(
			call.env.DIRECTORY,
			{
				principalId: input.principal_id ?? null,
				endpointId: input.endpoint_id ?? null,
				after: input.after ?? null,
				before: before?.[0] ?? null,
				limit: input.limit ?? WEBHOOK_LOG_LIMITS.defaultPageSize,
				retentionDays: policy.retentionDays,
			},
			now,
		);
		return { deliveries: page.deliveries, next_cursor: page.next === null ? null : encodeCursor([page.next]) };
	},

	async "webhooks.admin_list_endpoints"(call, input) {
		requireAdmin(call, "read the webhook endpoints");
		// As the other endpoint lists: copy the rows that the previous Worker inserted, so each endpoint shows.
		await adoptLegacyWebhooks(call.env.DIRECTORY);
		const after =
			input.cursor === undefined ? null : decodeCursor<[string, string]>(input.cursor, ["string", "string"]);
		if (input.cursor !== undefined && after === null) badCursor();
		const page = await listAdminEndpoints(call.env.DIRECTORY, {
			principalId: input.principal_id ?? null,
			after,
			limit: input.limit ?? WEBHOOK_LOG_LIMITS.defaultPageSize,
		});
		return { endpoints: page.endpoints, next_cursor: page.next === null ? null : encodeCursor(page.next) };
	},

	async "webhooks.get_log_settings"(call) {
		requireAdmin(call, "read the settings of the webhook log");
		return await readLogSettings(call.env.DIRECTORY, Date.now());
	},

	async "webhooks.update_log_settings"(call, input) {
		requireAdmin(call, "change the settings of the webhook log");
		// The schema accepts only a value of WEBHOOK_LOG_DAYS.
		const days = input.retention_days as WebhookLogDays;
		const settings = await updateRetention(call.env.DIRECTORY, days, Date.now());
		auditLog(call, "webhooks.update_log_settings", "retention_days", String(days));
		return settings;
	},

	async "webhooks.start_capture"(call, input) {
		requireAdmin(call, "start a capture of webhook bodies");
		const minutes = input.minutes as WebhookCaptureMinutes;
		const settings = await startCapture(
			call.env.DIRECTORY,
			{
				principalId: input.principal_id ?? null,
				endpointId: input.endpoint_id ?? null,
				minutes,
				startedBy: call.caller.id,
			},
			Date.now(),
		);
		if (settings === null) {
			throw new OperationError("conflict", "The webhook log is off. Set the days of the log before a capture.");
		}
		auditLog(call, "webhooks.start_capture", input.endpoint_id ?? input.principal_id ?? "all", `${minutes}m`);
		return settings;
	},

	async "webhooks.stop_capture"(call) {
		requireAdmin(call, "stop a capture of webhook bodies");
		const settings = await stopCapture(call.env.DIRECTORY, Date.now());
		auditLog(call, "webhooks.stop_capture", "capture");
		return settings;
	},
};
