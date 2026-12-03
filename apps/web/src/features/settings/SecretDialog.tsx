import type { CreatedApiKey, CreatedWebhookEndpoint, Invite, Principal } from "@asterra/contracts";
import { type ReactNode, useId, useRef, useState } from "react";
import { Dialog } from "../../lib/Dialog.tsx";
import { fullDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { expiryLabel } from "./ttl.ts";
import { testEndpoint } from "./webhookApi.ts";

/** Shows the secret of a new API token. The server returns it once and never again. */
export function SecretDialog({
	apiKey,
	title,
	onClose,
	children,
}: {
	apiKey: CreatedApiKey;
	title?: string | undefined;
	onClose: () => void;
	/** More text under the token, for example what to do next. */
	children?: ReactNode;
}) {
	return (
		<OneTimeSecretDialog
			title={title ?? "Copy the new API token"}
			label={`API token “${apiKey.label}”`}
			secret={apiKey.secret}
			warning="This token is shown only once. Copy it now and keep it in a safe place. Anyone with the token can act as its owner."
			onClose={onClose}
		>
			<p className="field-hint">Scopes: {apiKey.scopes.join(", ")}</p>
			<p className="field-hint">
				Expires: {apiKey.expires_at ? `${expiryLabel(apiKey.expires_at)} (${fullDate(apiKey.expires_at)})` : "Never"}
			</p>
			{children}
		</OneTimeSecretDialog>
	);
}

/**
 * Shows the signing secret of a new webhook, or the new secret after a rotation. The server returns it once and
 * never again. A test POST lets the person see that the receiver accepts the secret.
 */
export function WebhookSecretDialog({
	endpoint,
	problem,
	onClose,
}: {
	endpoint: CreatedWebhookEndpoint;
	/** A problem with the events of the new webhook. It shows here, because this dialog covers the page. */
	problem?: string | null;
	onClose: () => void;
}) {
	const previousUntil = endpoint.previous_secret_expires_at;
	return (
		<OneTimeSecretDialog
			title={previousUntil ? "Copy the new signing secret" : "Copy the signing secret"}
			label={`Signing secret of “${endpoint.label}”`}
			secret={endpoint.secret}
			warning={`This secret is shown only once. Copy it now and give it to the receiver of the webhook, which uses it to verify each POST (${
				endpoint.signature_scheme === "stripe" ? "the signature form of Stripe" : "Standard Webhooks"
			}).`}
			onClose={onClose}
		>
			<p className="field-hint">URL: {endpoint.url}</p>
			{previousUntil && (
				<p className="field-hint">
					The old secret also signs each POST until {fullDate(previousUntil)}. Give the new secret to the receiver
					before then.
				</p>
			)}
			<WebhookTest endpointId={endpoint.id} />
			{problem && (
				<p className="form-error" role="alert">
					{problem}
				</p>
			)}
		</OneTimeSecretDialog>
	);
}

/** A button that sends a test POST, and the answer of the receiver under it. */
function WebhookTest({ endpointId }: { endpointId: string }) {
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

	async function run() {
		setBusy(true);
		setResult(null);
		setResult(await testEndpoint(endpointId));
		setBusy(false);
	}

	return (
		<div className="webhook-test">
			<p className="field-hint">After the receiver has the secret, send a test POST to make sure that it verifies.</p>
			<button type="button" className="button button-small" onClick={() => void run()} disabled={busy}>
				{busy ? "Sending…" : "Send a test POST"}
			</button>
			<p className={result && !result.ok ? "form-error" : "field-hint"} role="status">
				{result?.text}
			</p>
		</div>
	);
}

/** Shows a new invite link of a person. The server returns it once and never again. */
export function InviteLinkDialog({
	person,
	invite,
	title,
	onClose,
}: {
	person: Pick<Principal, "display_name" | "address">;
	invite: Invite;
	title?: string | undefined;
	onClose: () => void;
}) {
	return (
		<OneTimeSecretDialog
			title={title ?? `Copy the invite link for ${person.display_name}`}
			label="Invite link"
			secret={invite.url}
			warning={`This link is shown only once. Send it to ${person.display_name} only: anyone with the link can set the password of ${person.address}.`}
			onClose={onClose}
		>
			<p className="field-hint">
				The link works one time, until {fullDate(invite.expires_at)}. {person.display_name} opens it, chooses a
				password, and is signed in.
			</p>
		</OneTimeSecretDialog>
	);
}

/** A secret that the server returns once, with a copy button. */
function OneTimeSecretDialog({
	title,
	label,
	secret,
	warning,
	onClose,
	children,
}: {
	title: string;
	label: string;
	secret: string;
	warning: string;
	onClose: () => void;
	children?: ReactNode;
}) {
	const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
	const inputRef = useRef<HTMLInputElement>(null);
	const inputId = useId();
	const warningId = useId();

	async function copy() {
		try {
			await navigator.clipboard.writeText(secret);
			setCopied("yes");
		} catch {
			inputRef.current?.select();
			setCopied("failed");
		}
	}

	return (
		<Dialog title={title} onClose={onClose} className="dialog-small">
			<div className="dialog-body">
				<p id={warningId} className="warning-box">
					<Icon name="warning" size={18} />
					<span>{warning}</span>
				</p>
				<label htmlFor={inputId} className="field-label">
					{label}
				</label>
				<div className="secret-row">
					<input
						ref={inputRef}
						id={inputId}
						className="input input-mono"
						readOnly
						value={secret}
						aria-describedby={warningId}
						onFocus={(event) => event.currentTarget.select()}
					/>
					<button type="button" className="button button-primary" onClick={() => void copy()} data-autofocus>
						<Icon name="copy" size={16} />
						Copy
					</button>
				</div>
				<p className="field-hint" aria-live="polite">
					{copied === "yes" && "Copied to the clipboard."}
					{copied === "failed" && "Copy did not work. The secret is selected: press Ctrl+C or Cmd+C."}
				</p>
				{children}
			</div>
			<div className="dialog-actions">
				<button type="button" className="button" onClick={onClose}>
					Done
				</button>
			</div>
		</Dialog>
	);
}
