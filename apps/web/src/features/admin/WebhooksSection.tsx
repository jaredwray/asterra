import {
	type AdminWebhookEndpoint,
	type Principal,
	WEBHOOK_LOG_LIMITS,
	type WebhookDelivery,
} from "@asterra/contracts";
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { fullDate, shortDate } from "../../lib/format.ts";
import { Select } from "../../lib/Select.tsx";

const STATUS_NAMES: Record<WebhookDelivery["status"], string> = {
	delivered: "Delivered",
	retrying: "Retrying",
	failed: "Failed",
};

interface WebhooksSectionProps {
	/** The people and agents of the directory, for the user filter and the names in the rows. */
	principals: readonly Principal[];
}

type LogState = { status: "loading" } | { status: "error"; error: string } | { status: "ready" };

/** The host of a URL, or the URL when it does not parse. */
function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/** A request body is JSON from Asterra. It shows with indents when it parses. */
function pretty(json: string): string {
	try {
		return JSON.stringify(JSON.parse(json), null, 2);
	} catch {
		return json;
	}
}

/**
 * Admin › Webhooks: each POST of the webhooks and of MCP Events (`webhooks.admin_list_deliveries`), newest first.
 * A filter keeps the POST requests of one person or agent (the creator or the target), and of one endpoint. A row
 * opens to show the request body and the start of the response body. The response body is text from a server
 * outside Asterra, so it shows as plain text only.
 */
export function WebhooksSection({ principals }: WebhooksSectionProps) {
	const headingId = useId();
	const userId = useId();
	const endpointFilterId = useId();
	const [principalId, setPrincipalId] = useState("");
	const [endpointId, setEndpointId] = useState("");
	const [endpoints, setEndpoints] = useState<AdminWebhookEndpoint[]>([]);
	const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
	const [cursor, setCursor] = useState<string | null>(null);
	const [state, setState] = useState<LogState>({ status: "loading" });
	const [more, setMore] = useState(false);
	const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
	// A newer load replaces the answer of an older one, so a quick filter change shows the right rows.
	const generation = useRef(0);

	const filter = useCallback(
		() => ({
			...(principalId ? { principal_id: principalId } : {}),
			...(endpointId ? { endpoint_id: endpointId } : {}),
		}),
		[principalId, endpointId],
	);

	const load = useCallback(async () => {
		const current = ++generation.current;
		// The rows of the last filter must not show with the new filter, and their cursor must not load more of them.
		setDeliveries([]);
		setCursor(null);
		setOpen(new Set());
		setState({ status: "loading" });
		try {
			const [page, listed] = await Promise.all([
				api.call("webhooks.admin_list_deliveries", filter()),
				api.call("webhooks.admin_list_endpoints", {
					...(principalId ? { principal_id: principalId } : {}),
					limit: WEBHOOK_LOG_LIMITS.pageSize,
				}),
			]);
			if (current !== generation.current) return;
			setDeliveries(page.deliveries);
			setCursor(page.next_cursor);
			setEndpoints(listed.endpoints);
			setState({ status: "ready" });
		} catch (caught) {
			if (current !== generation.current) return;
			setState({ status: "error", error: errorMessage(caught) });
		}
	}, [filter, principalId]);

	useEffect(() => {
		void load();
	}, [load]);

	async function loadMore() {
		if (!cursor || state.status !== "ready" || more) return;
		// A new number makes each older answer stale. A later `load` makes this answer stale.
		const current = ++generation.current;
		setMore(true);
		try {
			const page = await api.call("webhooks.admin_list_deliveries", { ...filter(), cursor });
			if (current !== generation.current) return;
			setDeliveries((shown) => [...shown, ...page.deliveries]);
			setCursor(page.next_cursor);
		} catch (caught) {
			if (current !== generation.current) return;
			setState({ status: "error", error: errorMessage(caught) });
		} finally {
			setMore(false);
		}
	}

	function toggle(id: number) {
		setOpen((shown) => {
			const next = new Set(shown);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}

	const nameOf = (id: string) => principals.find((principal) => principal.id === id)?.display_name ?? id;
	const userOptions = [
		{ value: "", label: "All users" },
		...[...principals]
			.sort((a, b) => a.display_name.localeCompare(b.display_name))
			.map((principal) => ({ value: principal.id, label: principal.display_name, description: principal.address })),
	];
	const endpointOptions = [
		{ value: "", label: "All endpoints" },
		...endpoints.map((endpoint) => ({
			value: endpoint.id,
			label: endpoint.label || hostOf(endpoint.url),
			description: endpoint.protocol === "mcp_events" ? `MCP Events · ${endpoint.url}` : endpoint.url,
		})),
		// A row can name an endpoint that is not in the list: a deleted endpoint, or one beyond the first page.
		...(endpointId && !endpoints.some((endpoint) => endpoint.id === endpointId)
			? [{ value: endpointId, label: "A different endpoint", description: endpointId }]
			: []),
	];

	return (
		<section aria-labelledby={headingId} className="panel-card">
			<div className="activity-head">
				<h2 id={headingId} className="subpanel-title">
					Deliveries
				</h2>
				<div className="activity-tools">
					<label htmlFor={userId} className="visually-hidden">
						User
					</label>
					<Select
						id={userId}
						value={principalId}
						options={userOptions}
						onChange={(value) => {
							setPrincipalId(value);
							setEndpointId("");
						}}
					/>
					<label htmlFor={endpointFilterId} className="visually-hidden">
						Endpoint
					</label>
					<Select id={endpointFilterId} value={endpointId} options={endpointOptions} onChange={setEndpointId} />
					<button type="button" className="button button-small" onClick={() => void load()}>
						Refresh
					</button>
				</div>
			</div>
			<p className="row-note">
				Each POST that Asterra sent to a webhook or an MCP Events subscription in the last {WEBHOOK_LOG_LIMITS.days}{" "}
				days. The user filter matches the person or agent that created the webhook, or whose events it gets.
			</p>
			{state.status === "error" && (
				<div className="form-error" role="alert">
					<p>The deliveries did not load. {state.error}</p>
					<button type="button" className="button button-small" onClick={() => void load()}>
						Try again
					</button>
				</div>
			)}
			{state.status === "loading" && <p className="panel-empty">Loading the deliveries…</p>}
			{state.status === "ready" && deliveries.length === 0 && (
				<p className="panel-empty">No webhook was sent in the last {WEBHOOK_LOG_LIMITS.days} days.</p>
			)}
			{deliveries.length > 0 && (
				<div className="table-scroll">
					<table className="table table-rows">
						<caption className="visually-hidden">Webhook deliveries, newest first</caption>
						<thead>
							<tr>
								<th scope="col">Time</th>
								<th scope="col">Event</th>
								<th scope="col">Endpoint</th>
								<th scope="col">Status</th>
								<th scope="col" className="col-optional">
									Created by
								</th>
								<th scope="col" className="col-optional">
									Duration
								</th>
								<th scope="col">
									<span className="visually-hidden">Details</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{deliveries.map((delivery) => {
								const expanded = open.has(delivery.id);
								const detailId = `webhook-delivery-${delivery.id}`;
								return (
									<Fragment key={delivery.id}>
										<tr>
											<td className="cell-date" title={fullDate(delivery.sent_at)}>
												{shortDate(delivery.sent_at)}
											</td>
											<td>
												<code>{delivery.event}</code>
												<div className="row-note">
													{delivery.attempt > 1 ? `Attempt ${delivery.attempt} · ` : ""}
													For {nameOf(delivery.target_id)}
												</div>
											</td>
											<td>
												{delivery.label || hostOf(delivery.url)}
												<div className="row-note">
													{delivery.protocol === "mcp_events" ? "MCP Events · " : ""}
													{delivery.url}
												</div>
											</td>
											<td>
												<span className={delivery.status === "failed" ? "status status-failed" : "status"}>
													{STATUS_NAMES[delivery.status]}
												</span>
												<div className="row-note">
													{delivery.response_status !== null ? `HTTP ${delivery.response_status}` : delivery.error}
												</div>
											</td>
											<td className="col-optional">{nameOf(delivery.created_by)}</td>
											<td className="col-optional">
												{delivery.duration_ms === null ? "—" : `${delivery.duration_ms} ms`}
											</td>
											<td className="cell-actions">
												<button
													type="button"
													className="button button-small"
													aria-expanded={expanded}
													aria-controls={expanded ? detailId : undefined}
													aria-label={`${expanded ? "Hide" : "Show"} the details of ${delivery.event}, ${fullDate(delivery.sent_at)}`}
													onClick={() => toggle(delivery.id)}
												>
													{expanded ? "Hide" : "Show"}
												</button>
											</td>
										</tr>
										{expanded && (
											<tr id={detailId} className="webhook-detail-row">
												<td colSpan={7}>
													<div className="webhook-detail">
														<p className="row-note">
															<code>webhook-id: {delivery.webhook_id}</code>
														</p>
														{endpointId !== delivery.endpoint_id && (
															<button
																type="button"
																className="button button-small"
																onClick={() => setEndpointId(delivery.endpoint_id)}
															>
																Show only this endpoint
															</button>
														)}
														<h3 className="webhook-detail-title">Request body</h3>
														<pre className="webhook-detail-body">{pretty(delivery.request_body)}</pre>
														<h3 className="webhook-detail-title">
															Response
															{delivery.response_status !== null ? ` (HTTP ${delivery.response_status})` : ""}
														</h3>
														{delivery.response_body === null ? (
															<p className="row-note">
																No answer came
																{delivery.error ? ` (${delivery.error})` : ""}.
															</p>
														) : (
															<>
																<p className="row-note">
																	Text from the receiver, not from Asterra.
																	{delivery.response_truncated
																		? ` The log keeps only the start (${WEBHOOK_LOG_LIMITS.responseBytes} bytes at most).`
																		: ""}
																</p>
																<pre className="webhook-detail-body">{delivery.response_body || "(empty)"}</pre>
															</>
														)}
													</div>
												</td>
											</tr>
										)}
									</Fragment>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
			<p className="visually-hidden" role="status">
				{state.status === "ready" ? `${deliveries.length} deliveries shown.` : ""}
			</p>
			{cursor && (
				<button type="button" className="button button-small" onClick={() => void loadMore()} disabled={more}>
					{more ? "Loading…" : "Load more"}
				</button>
			)}
		</section>
	);
}
