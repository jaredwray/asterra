import {
	type AdminWebhookEndpoint,
	type Principal,
	WEBHOOK_LOG_LIMITS,
	type WebhookDelivery,
	type WebhookLogSettings,
} from "@asterra/contracts";
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { fullDate, shortDate } from "../../lib/format.ts";
import { Select } from "../../lib/Select.tsx";
import { WebhookLogCard } from "./WebhookLogCard.tsx";
import { bodyNote, daysLabel, isLive, LIVE_POLL_MS, mergeNewer } from "./webhookLogModel.ts";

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
 * opens to show the request body and the start of the response body, when a capture kept them. The response body is
 * text from a server outside Asterra, so it shows as plain text only. While a capture runs, the list polls for new
 * rows each `LIVE_POLL_MS`.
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
	const [settings, setSettings] = useState<WebhookLogSettings | null>(null);
	const [settingsError, setSettingsError] = useState<string | null>(null);
	// The text of the status line after a live poll found new rows.
	const [news, setNews] = useState<string | null>(null);
	// A newer load replaces the answer of an older one, so a quick filter change shows the right rows.
	const generation = useRef(0);
	// A poll reads the rows that show now, not the rows of the render that started the timer.
	const shownRef = useRef<WebhookDelivery[]>([]);
	shownRef.current = deliveries;
	const readyRef = useRef(false);
	readyRef.current = state.status === "ready";
	// A change in the card adds one. A poll that started before the change must not put its older settings back.
	const settingsVersion = useRef(0);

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
		setNews(null);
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

	useEffect(() => {
		let stale = false;
		api.call("webhooks.get_log_settings", {}).then(
			(read) => {
				if (!stale) setSettings(read);
			},
			(caught: unknown) => {
				if (!stale) setSettingsError(errorMessage(caught));
			},
		);
		return () => {
			stale = true;
		};
	}, []);

	// The settings have no capture after its end or its stop. So the view keeps the end of the last capture that it
	// saw: the poll continues for `LIVE_GRACE_MS` after that time. A stop before the end moves the end to now.
	const captureUntil = settings?.capture?.until ?? null;
	const [until, setUntil] = useState<string | null>(null);
	useEffect(() => {
		const now = Date.now();
		setUntil((last) => captureUntil ?? (last !== null && Date.parse(last) > now ? new Date(now).toISOString() : last));
	}, [captureUntil]);

	// The live poll. It starts when a capture starts, and stops a short time after the capture ends.
	useEffect(() => {
		if (until === null) return;
		let busy = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		async function poll() {
			if (busy || document.hidden || !readyRef.current) return;
			const version = settingsVersion.current;
			if (!isLive(until, Date.now())) {
				clearInterval(timer);
				// The last read of the settings: a tab that was hidden at the end of the capture still shows the capture.
				busy = true;
				try {
					const read = await api.call("webhooks.get_log_settings", {});
					if (version === settingsVersion.current) setSettings(read);
				} catch {
					// The card keeps the settings that it has.
				} finally {
					busy = false;
				}
				return;
			}
			busy = true;
			// A poll does not take a new number: a load or a "Load more" after its start makes its answer stale.
			const current = generation.current;
			try {
				const [page, read] = await Promise.all([
					api.call("webhooks.admin_list_deliveries", {
						...filter(),
						after: shownRef.current[0]?.id ?? 0,
						limit: WEBHOOK_LOG_LIMITS.pageSize,
					}),
					api.call("webhooks.get_log_settings", {}),
				]);
				if (version === settingsVersion.current) setSettings(read);
				if (current !== generation.current) return;
				// More new rows than one page: a gap would show, so the list loads again from the newest row.
				if (page.next_cursor !== null) {
					void load();
					return;
				}
				const { added } = mergeNewer(shownRef.current, page.deliveries);
				if (added > 0) {
					setDeliveries((shown) => mergeNewer(shown, page.deliveries).rows);
					setNews(added === 1 ? "1 new delivery." : `${added} new deliveries.`);
				}
			} catch {
				// The next poll tries again. The Refresh button shows the error.
			} finally {
				busy = false;
			}
		}
		function onVisibility() {
			if (!document.hidden) void poll();
		}
		timer = setInterval(() => void poll(), LIVE_POLL_MS);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [until, filter, load]);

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

	const days = settings?.retention_days ?? null;
	const live = captureUntil !== null;
	const scopeText =
		days === null
			? "Each POST that Asterra sent to a webhook or an MCP Events subscription."
			: days === 0
				? "The log is off. Asterra writes no rows."
				: `Each POST that Asterra sent to a webhook or an MCP Events subscription in the last ${daysLabel(days)}.`;

	return (
		<>
			{settings !== null && (
				<WebhookLogCard
					settings={settings}
					onChange={(next) => {
						settingsVersion.current += 1;
						setSettings(next);
						// Other days change the rows that the list can show. Off shows no rows.
						if (next.retention_days !== settings.retention_days) void load();
					}}
					principalId={principalId}
					endpointId={endpointId}
					nameOf={(id) =>
						principals.find((principal) => principal.id === id)?.display_name ??
						endpoints.find((endpoint) => endpoint.id === id)?.label ??
						id
					}
				/>
			)}
			{settingsError !== null && (
				<p className="form-error" role="alert">
					The settings of the log did not load. {settingsError}
				</p>
			)}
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
					{scopeText} The user filter matches the person or agent that created the webhook, or whose events it gets.
					{live ? ` The list refreshes each ${LIVE_POLL_MS / 1000} seconds while the capture runs.` : ""}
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
					<p className="panel-empty">{days === 0 ? "The log is off." : "The log has no deliveries."}</p>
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
									const note = bodyNote(delivery);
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
															{note !== null ? (
																<>
																	<p className="row-note">{note}</p>
																	<p className="row-note">
																		{delivery.response_status !== null
																			? `The receiver answered with HTTP ${delivery.response_status}.`
																			: `No answer came${delivery.error ? ` (${delivery.error})` : ""}.`}
																	</p>
																</>
															) : (
																<>
																	{delivery.bodies_expire_at !== null && (
																		<p className="row-note">
																			Asterra removes these bodies at {fullDate(delivery.bodies_expire_at)}.
																		</p>
																	)}
																	<h3 className="webhook-detail-title">Request body</h3>
																	<pre className="webhook-detail-body">{pretty(delivery.request_body ?? "")}</pre>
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
					{state.status === "ready" ? (news ?? `${deliveries.length} deliveries shown.`) : ""}
				</p>
				{cursor && (
					<button type="button" className="button button-small" onClick={() => void loadMore()} disabled={more}>
						{more ? "Loading…" : "Load more"}
					</button>
				)}
			</section>
		</>
	);
}
