// The operations of Admin › Webhooks: the delivery log and the endpoints of the organization, for owners and admins.
import { WEBHOOK_LOG_LIMITS } from "@asterra/contracts";
import { type CallContext, isAdmin } from "../identity/index.ts";
import { decodeCursor, encodeCursor, type HandlerMap, OperationError } from "../platform/index.ts";
import { listAdminEndpoints, listDeliveries } from "./log.ts";

type AdminWebhookOperation = "webhooks.admin_list_deliveries" | "webhooks.admin_list_endpoints";

/** Only an owner or an admin reads the webhooks of the organization. Never an agent or a service account. */
function requireAdmin(call: CallContext, action: string): void {
	if (!isAdmin(call.caller)) throw new OperationError("forbidden", `Only owners and admins can ${action}.`);
}

function badCursor(): never {
	throw new OperationError("invalid", "The cursor is not valid. Use next_cursor from the last page.");
}

export const adminWebhookHandlers: Pick<HandlerMap<CallContext>, AdminWebhookOperation> = {
	async "webhooks.admin_list_deliveries"(call, input) {
		requireAdmin(call, "read the webhook deliveries");
		const before = input.cursor === undefined ? null : decodeCursor<[number]>(input.cursor, ["number"]);
		if (input.cursor !== undefined && before === null) badCursor();
		const page = await listDeliveries(
			call.env.DIRECTORY,
			{
				principalId: input.principal_id ?? null,
				endpointId: input.endpoint_id ?? null,
				before: before?.[0] ?? null,
				limit: input.limit ?? WEBHOOK_LOG_LIMITS.defaultPageSize,
			},
			Date.now(),
		);
		return { deliveries: page.deliveries, next_cursor: page.next === null ? null : encodeCursor([page.next]) };
	},

	async "webhooks.admin_list_endpoints"(call, input) {
		requireAdmin(call, "read the webhook endpoints");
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
};
