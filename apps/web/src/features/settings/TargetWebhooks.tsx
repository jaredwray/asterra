import {
	type CreatedWebhookEndpoint,
	type ListedWebhookEndpoint,
	WEBHOOK_LIMITS,
	WEBHOOK_SIGNATURE_SCHEMES,
	type WebhookDomain,
	type WebhookEndpoint,
	type WebhookSignatureScheme,
} from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { Dialog } from "../../lib/Dialog.tsx";
import { fullDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { Select, type SelectOption } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";
import { useSession } from "../auth/session.tsx";
import { EventPicker } from "./EventPicker.tsx";
import { WebhookSecretDialog } from "./SecretDialog.tsx";
import { EventLines, keysOf, LastDelivery, stoppedKeysOf, useLatest, useWebhookDomains } from "./Webhooks.tsx";
import { failureText, listSubscriptions, saveEvents, testEndpoint } from "./webhookApi.ts";
import {
	type ListedSubscription,
	managesWebhook,
	otherEventsText,
	ownerLine,
	principalText,
	stoppedText,
	type WebhookPrincipal,
	type WebhookRow,
	webhookRows,
} from "./webhookModel.ts";

interface TargetWebhooksProps {
	heading: string;
	/** The agent, the team mailbox or the shared drive whose events the webhooks send. */
	targetId: string;
	/** The name of the target in the dialog, for example the name of the agent. */
	targetName: string;
	/** The products of the target. An agent has each product. A team mailbox has mail only. */
	domains: readonly WebhookDomain[];
	/** True when the person can send events of this target to a webhook of their own. For an agent, only its sponsor. */
	canCreate: boolean;
	/**
	 * True when the target is an agent that the person manages. The list then also has each webhook that the
	 * agent owns, and a new webhook belongs to the agent. A new chat event starts with only the messages for the agent.
	 */
	agent?: boolean;
	/** The directory, for the name of the owner and the creator of a webhook. */
	principals?: readonly WebhookPrincipal[];
	note?: string;
}

/**
 * The webhooks that get the events of one target that a person manages: an agent, a team mailbox or a
 * shared drive. For an agent, the list also has each webhook that the agent owns. Each row names the owner.
 * **Edit events** opens the check boxes of one webhook. A person who did not create the webhook can clear
 * an event, but cannot add one. **Add webhook** always creates a new webhook for this target. For an agent,
 * the agent is the owner of that webhook. The owner, the creator and a person who manages the agent that owns
 * a webhook can delete it.
 */
export function TargetWebhooks({
	heading,
	targetId,
	targetName,
	domains,
	canCreate,
	agent,
	principals,
	note,
}: TargetWebhooksProps) {
	const toast = useToast();
	const { whoami } = useSession();
	const me = whoami.principal.id;
	const allowed = useWebhookDomains(domains);
	const held = useWebhookDomains();
	const [subscriptions, setSubscriptions] = useState<ListedSubscription[] | null>(null);
	const [endpoints, setEndpoints] = useState<ListedWebhookEndpoint[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [dialog, setDialog] = useState<{ row: WebhookRow | null } | null>(null);
	const [deleting, setDeleting] = useState<WebhookRow | null>(null);
	const [giving, setGiving] = useState<WebhookEndpoint | null>(null);
	const [created, setCreated] = useState<{ endpoint: CreatedWebhookEndpoint; problem: string | null } | null>(null);
	const [rotating, setRotating] = useState<WebhookEndpoint | null>(null);
	const [stopOld, setStopOld] = useState(false);
	const [testing, setTesting] = useState<string | null>(null);
	const headingId = useId();

	async function sendTest(endpoint: WebhookEndpoint) {
		setTesting(endpoint.id);
		const { ok, text } = await testEndpoint(endpoint.id);
		setTesting(null);
		toast({ message: `Test POST to “${endpoint.label}”: ${text}`, ...(ok ? {} : { tone: "error" as const }) });
		void load();
	}

	const listAll = useCallback(
		async () => (await Promise.all(allowed.map((domain) => listSubscriptions(domain, targetId)))).flat(),
		[allowed, targetId],
	);
	const agentId = agent ? targetId : undefined;
	const directory = useMemo(
		() => new Map((principals ?? []).map((principal) => [principal.id, principal])),
		[principals],
	);
	const names = useMemo(
		() => new Map([...directory].map(([id, principal]) => [id, principal.display_name])),
		[directory],
	);
	// The list of endpoints needs one webhook scope. A session without one gets the subscriptions only.
	const lists = held.length > 0;
	const fetchAll = useCallback(
		() =>
			Promise.all([
				listAll(),
				// The webhooks of the person: one with no event stays in the list, so the person can delete it.
				canCreate && lists ? api.call("webhooks.list_endpoints", {}).then((result) => result.endpoints) : [],
				// The webhooks that the agent owns, also one that has no event of the agent.
				agentId !== undefined && lists
					? api.call("webhooks.list_endpoints", { principal_id: agentId }).then((result) => result.endpoints)
					: [],
			]),
		[listAll, canCreate, lists, agentId],
	);
	// The buttons are off while the list loads, so a dialog never opens with the events of an old list.
	const { load, loading } = useLatest(
		fetchAll,
		([listed, own, ofAgent]) => {
			setSubscriptions(listed);
			setEndpoints([...own, ...ofAgent]);
			setError(null);
		},
		// An old list must not stay after a load that failed. Edit on old events sends wrong changes.
		(caught) => {
			setSubscriptions(null);
			setEndpoints([]);
			setError(errorMessage(caught));
		},
	);

	useEffect(() => {
		void load();
	}, [load]);

	const rows = subscriptions === null ? null : webhookRows(subscriptions, endpoints, { viewerId: me, agentId });
	/** True for a webhook that the person sees in full and can delete. The page of an agent is for its managers. */
	const manages = (endpoint: WebhookEndpoint) =>
		endpoint.owner_id === agentId || managesWebhook(endpoint, whoami.principal, directory);

	return (
		<section className="panel" aria-labelledby={headingId}>
			<div className="panel-head">
				<header className="panel-heading">
					<h2 id={headingId} className="panel-title">
						{heading}
					</h2>
					<p className="panel-note">
						Asterra sends a signed POST to each webhook when one of its events occurs. The POST has ids. A chat POST
						also has the message text.
						{note && ` ${note}`}
					</p>
				</header>
				{canCreate && (
					<button
						type="button"
						className="button button-small"
						onClick={() => setDialog({ row: null })}
						disabled={rows === null || loading}
					>
						<Icon name="plus" size={16} />
						Add webhook
					</button>
				)}
			</div>
			{error && (
				<p className="form-error" role="alert">
					The webhooks did not load. {error}
				</p>
			)}
			<div className="panel-card panel-card-list">
				{rows === null && !error && <p className="panel-empty">Loading webhooks…</p>}
				{rows === null && error && (
					<p className="panel-empty">
						<button type="button" className="button" onClick={() => void load()} disabled={loading}>
							Try again
						</button>
					</p>
				)}
				{rows !== null && rows.length === 0 && <p className="panel-empty">No webhooks yet.</p>}
				{rows !== null && rows.length > 0 && (
					<div className="table-scroll">
						<table className="table table-rows">
							<caption className="visually-hidden">{heading}</caption>
							<thead>
								<tr>
									<th scope="col">Webhook</th>
									<th scope="col" className="col-optional">
										Last delivery
									</th>
									<th scope="col" className="cell-actions">
										<span className="visually-hidden">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{rows.map((row) => {
									const { endpoint } = row;
									return (
										<tr key={endpoint.id} className={endpoint.status === "disabled" ? "row-muted" : undefined}>
											<td>
												<div className="row-title">
													{endpoint.label}
													{endpoint.status === "disabled" && <span className="status status-failed">Stopped</span>}
												</div>
												<div className="row-note cell-url">{endpoint.url}</div>
												<div className="row-note">{ownerLine(endpoint, me, names)}</div>
												{row.subscriptions.length === 0 && row.otherCount > 0 ? (
													<div className="row-note">No events of {targetName}.</div>
												) : (
													<EventLines subscriptions={row.subscriptions} />
												)}
												{row.otherCount > 0 && <div className="row-note">{otherEventsText(row.otherCount)}</div>}
												{endpoint.status === "disabled" && (
													<div className="row-note">
														Stopped: {stoppedText({ status: "active", disabled_reason: null }, endpoint)}.
													</div>
												)}
												{endpoint.created_by === me && endpoint.previous_secret_expires_at && (
													<div className="row-note">
														The old signing secret also signs until {fullDate(endpoint.previous_secret_expires_at)}.
													</div>
												)}
											</td>
											<LastDelivery endpoint={endpoint} unknown={!manages(endpoint)} />
											<td className="cell-actions">
												<div className="row-actions row-actions-text">
													<button
														type="button"
														className="button button-small"
														onClick={() => setDialog({ row })}
														aria-label={`Edit events of ${endpoint.label}`}
														disabled={loading}
													>
														Edit events
													</button>
													{agentId !== undefined &&
														canCreate &&
														endpoint.created_by === me &&
														endpoint.owner_id === me && (
															<button
																type="button"
																className="button button-small"
																onClick={() => setGiving(endpoint)}
																aria-label={`Give webhook ${endpoint.label} to ${targetName}`}
																disabled={loading}
															>
																Give to {targetName}
															</button>
														)}
													{endpoint.created_by === me && endpoint.status === "active" && (
														<>
															<button
																type="button"
																className="button button-small"
																onClick={() => void sendTest(endpoint)}
																aria-label={`Send a test POST to ${endpoint.label}`}
																disabled={testing === endpoint.id}
															>
																{testing === endpoint.id ? "Sending…" : "Send test"}
															</button>
															<button
																type="button"
																className="button button-small"
																onClick={() => {
																	setStopOld(false);
																	setRotating(endpoint);
																}}
																aria-label={`New signing secret for ${endpoint.label}`}
															>
																New secret
															</button>
														</>
													)}
													{manages(endpoint) && (
														<button
															type="button"
															className="button button-small button-danger-outline"
															onClick={() => setDeleting(row)}
															aria-label={`Delete webhook ${endpoint.label}`}
														>
															Delete
														</button>
													)}
												</div>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</div>
			{dialog && (
				<TargetEventsDialog
					row={dialog.row}
					targetId={targetId}
					targetName={targetName}
					agent={agent === true}
					creatorName={dialog.row ? principalText(dialog.row.endpoint.created_by, me, names) : null}
					domains={allowed}
					canAdd={(endpoint) => canCreate && endpoint.created_by === me && endpoint.status === "active"}
					refresh={async (id) => (await listAll()).filter((row) => row.endpoint.id === id)}
					onClose={() => {
						setDialog(null);
						// A save that failed in part changed some events, so the list loads again.
						void load();
					}}
					onSaved={(endpoint) => {
						setDialog(null);
						toast({ message: `Events of “${endpoint.label}” saved.` });
						void load();
					}}
					onCreated={(endpoint, failures) => {
						setDialog(null);
						// The secret dialog covers the page, so the problem shows in it and not in a toast.
						setCreated({
							endpoint,
							problem:
								failures.length > 0
									? `Asterra created the webhook, but did not add each event. ${failureText(failures)} Select Edit events to try again.`
									: null,
						});
						void load();
					}}
				/>
			)}
			{created && (
				<WebhookSecretDialog endpoint={created.endpoint} problem={created.problem} onClose={() => setCreated(null)} />
			)}
			{rotating && (
				<ConfirmDialog
					title="Make a new signing secret?"
					confirmLabel="Make new secret"
					onClose={() => setRotating(null)}
					onConfirm={async () => {
						const { endpoint } = await api.call("webhooks.rotate_secret", {
							endpoint_id: rotating.id,
							previous_secret_hours:
								stopOld || rotating.previous_secret_expires_at ? 0 : WEBHOOK_LIMITS.previousSecretHours,
						});
						setCreated({ endpoint, problem: null });
						await load();
					}}
				>
					{rotating.previous_secret_expires_at ? (
						// A second overlap would stop the secret that the receiver possibly still uses, so the server refuses it.
						<p>
							Asterra makes a new signing secret for <strong>{rotating.label}</strong> and shows it once. Two secrets
							already sign each POST, until {fullDate(rotating.previous_secret_expires_at)}. So the new secret is the
							only one that signs: the current secret and the old secret stop now.
						</p>
					) : (
						<>
							<p>
								Asterra makes a new signing secret for <strong>{rotating.label}</strong> and shows it once. For{" "}
								{WEBHOOK_LIMITS.previousSecretHours} hours, each POST also has the signature of the old secret, so the
								receiver can change to the new secret.
							</p>
							<label className="check-row">
								<input
									type="checkbox"
									className="checkbox"
									checked={stopOld}
									onChange={(event) => setStopOld(event.target.checked)}
								/>
								<span>
									Stop the old secret now
									<span className="check-hint">
										Use this when the old secret leaked. Then only the new secret signs.
									</span>
								</span>
							</label>
						</>
					)}
				</ConfirmDialog>
			)}
			{deleting && (
				<ConfirmDialog
					title="Delete this webhook?"
					confirmLabel="Delete webhook"
					danger
					onClose={() => setDeleting(null)}
					onConfirm={async () => {
						await api.call("webhooks.delete_endpoint", { endpoint_id: deleting.endpoint.id });
						toast({ message: `Webhook “${deleting.endpoint.label}” deleted.` });
						await load();
					}}
				>
					<p>
						Delete <strong>{deleting.endpoint.label}</strong>? Asterra sends no more POST requests to{" "}
						{deleting.endpoint.url}. You cannot undo this.
					</p>
					{deleting.endpoint.owner_id !== me && (
						<p>{principalText(deleting.endpoint.owner_id, me, names)} is the owner of this webhook.</p>
					)}
					{deleting.otherCount > 0 && <p>{otherEventsText(deleting.otherCount)} They stop too.</p>}
				</ConfirmDialog>
			)}
			{giving && (
				<ConfirmDialog
					title={`Give this webhook to ${targetName}?`}
					confirmLabel="Give webhook"
					onClose={() => setGiving(null)}
					onConfirm={async () => {
						await api.call("webhooks.update_endpoint", { endpoint_id: giving.id, owner_id: targetId });
						toast({ message: `${targetName} is now the owner of “${giving.label}”.` });
						await load();
					}}
				>
					<p>
						{targetName} becomes the owner of <strong>{giving.label}</strong>. {targetName} then sees the URL, the
						deliveries and each event of this webhook, and can change or delete it.
					</p>
					<p>You stay the creator. Only you can add an event.</p>
				</ConfirmDialog>
			)}
		</section>
	);
}

/** The name of each form of `webhook-signature`. The record makes a new scheme a type error here until it has a name. */
const SCHEME_TEXT: Record<WebhookSignatureScheme, { label: string; description: string }> = {
	standard: { label: "Standard Webhooks", description: "v1,<base64>" },
	stripe: { label: "Stripe style", description: "t=<timestamp>,v1=<hex>" },
};
const SIGNATURE_SCHEMES: readonly SelectOption<WebhookSignatureScheme>[] = WEBHOOK_SIGNATURE_SCHEMES.map((value) => ({
	value,
	...SCHEME_TEXT[value],
}));

/**
 * The check boxes of one webhook for one target. With a row, it changes the events of that webhook.
 * Without a row, the person creates a new webhook for this target.
 */
function TargetEventsDialog({
	row,
	targetId,
	targetName,
	agent,
	creatorName,
	domains,
	canAdd,
	refresh,
	onClose,
	onSaved,
	onCreated,
}: {
	row: WebhookRow | null;
	targetId: string;
	targetName: string;
	agent: boolean;
	/** The name of the creator of the webhook of the row: only the creator can set an event. */
	creatorName: string | null;
	domains: readonly WebhookDomain[];
	canAdd: (endpoint: WebhookEndpoint) => boolean;
	/** Gets the subscriptions of an endpoint for this target from the server again. */
	refresh: (endpointId: string) => Promise<ListedSubscription[]>;
	onClose: () => void;
	onSaved: (endpoint: WebhookEndpoint) => void;
	onCreated: (endpoint: CreatedWebhookEndpoint, failures: string[]) => void;
}) {
	// The subscriptions as the server has them. A save that fails in part changes them.
	const [current, setCurrent] = useState<readonly ListedSubscription[]>(row?.subscriptions ?? []);
	const [selected, setSelected] = useState(() => keysOf(row?.subscriptions ?? []));
	const [url, setUrl] = useState("");
	const [label, setLabel] = useState("");
	const [authKey, setAuthKey] = useState("");
	const [scheme, setScheme] = useState<WebhookSignatureScheme>("standard");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const hintId = useId();
	const urlId = useId();
	const urlHintId = useId();
	const labelId = useId();
	const keyId = useId();
	const keyHintId = useId();
	const schemeId = useId();
	const schemeHintId = useId();
	// Without a row, the dialog always creates a new webhook.
	const creating = !row;
	const endpoint = row?.endpoint;
	const adds = creating || (endpoint ? canAdd(endpoint) : false);

	async function create() {
		if (!url.trim()) return setError("Enter the URL of the receiver.");
		setBusy(true);
		setError(null);
		try {
			const made = await api.call("webhooks.create_endpoint", {
				url: url.trim(),
				...(label.trim() ? { label: label.trim() } : {}),
				...(authKey.trim() ? { auth_key: authKey.trim() } : {}),
				...(scheme === "standard" ? {} : { signature_scheme: scheme }),
				// The webhook is for the agent, so the agent is its owner and sees it in its own list.
				...(agent ? { owner_id: targetId } : {}),
			});
			const applied = await saveEvents(made.endpoint, [], selected, refresh);
			onCreated(made.endpoint, applied.failures);
		} catch (caught) {
			setError(errorMessage(caught));
			setBusy(false);
		}
	}

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (creating) return create();
		if (!endpoint) return;
		setBusy(true);
		setError(null);
		const applied = await saveEvents(endpoint, current, selected, refresh);
		if (applied.failures.length > 0) {
			// A different person or tab can change the events. The next save starts from the server state.
			setCurrent(applied.subscriptions);
			setError(`Asterra did not save each event. ${failureText(applied.failures)}`);
			setBusy(false);
			return;
		}
		onSaved(endpoint);
	}

	return (
		<Dialog
			title={row ? `Events of ${row.endpoint.label}` : `Add a webhook for ${targetName}`}
			{...(row ? { description: row.endpoint.url } : {})}
			className="dialog-wide"
			onClose={() => !busy && onClose()}
		>
			<form onSubmit={submit} noValidate>
				<div className="dialog-body form-stack">
					{creating && (
						<>
							{agent && (
								<p className="field-hint">
									{targetName} is the owner of the new webhook: {targetName} sees it, and can change or delete it. The
									webhook gets only the events of {targetName} that you select. Only you can add an event later.
								</p>
							)}
							<div className="field">
								<label htmlFor={urlId} className="field-label">
									Receiver URL
								</label>
								<input
									id={urlId}
									className="input"
									type="url"
									value={url}
									placeholder="https://hooks.example.com/asterra"
									onChange={(event) => setUrl(event.target.value)}
									aria-describedby={urlHintId}
									disabled={busy}
									data-autofocus
								/>
								<p id={urlHintId} className="field-hint">
									An https URL with a public host name.
								</p>
							</div>
							<div className="field">
								<label htmlFor={labelId} className="field-label">
									Label (optional)
								</label>
								<input
									id={labelId}
									className="input"
									value={label}
									maxLength={WEBHOOK_LIMITS.labelChars}
									placeholder="For example: support bot"
									onChange={(event) => setLabel(event.target.value)}
									disabled={busy}
								/>
							</div>
							<div className="field">
								<label htmlFor={keyId} className="field-label">
									Auth key (optional)
								</label>
								<input
									id={keyId}
									className="input input-mono"
									type="password"
									autoComplete="new-password"
									value={authKey}
									maxLength={WEBHOOK_LIMITS.authKeyChars}
									onChange={(event) => setAuthKey(event.target.value)}
									aria-describedby={keyHintId}
									disabled={busy}
								/>
								<p id={keyHintId} className="field-hint">
									Sent as Authorization: Bearer &lt;key&gt; on each POST. Asterra never shows it again.
								</p>
							</div>
							<div className="field">
								<label htmlFor={schemeId} className="field-label">
									Signature
								</label>
								<Select
									id={schemeId}
									value={scheme}
									options={SIGNATURE_SCHEMES}
									onChange={setScheme}
									aria-describedby={schemeHintId}
									disabled={busy}
								/>
								<p id={schemeHintId} className="field-hint">
									The form of the webhook-signature header. Use the form that the receiver verifies.
								</p>
							</div>
						</>
					)}
					{(creating || endpoint) && (
						<>
							{!adds && (
								<p id={hintId} className="field-hint">
									{creatorName !== null && creatorName !== "You"
										? `You can clear an event here. Only the creator of this webhook (${creatorName}) can set an event.`
										: "You can clear an event here. You cannot set it again."}
								</p>
							)}
							<EventPicker
								groups={domains.map((domain) => ({ domain, targets: [{ id: targetId, name: targetName, agent }] }))}
								selected={selected}
								onChange={setSelected}
								canAdd={adds}
								saved={keysOf(current)}
								stopped={stoppedKeysOf(current)}
								disabled={busy}
								describedBy={adds ? undefined : hintId}
								autofocus={row !== null}
							/>
						</>
					)}
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose} disabled={busy}>
						Cancel
					</button>
					<button type="submit" className="button button-primary" disabled={busy || (!creating && !endpoint)}>
						{busy ? "Saving…" : row ? "Save" : "Add webhook"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}
