import {
	API_KEY_LIMITS,
	type ApiKey,
	type CreatedApiKey,
	type Principal,
	SCOPES,
	type Scope,
} from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { fullDate, shortDate } from "../../lib/format.ts";
import { Select } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";
import { useSession } from "../auth/session.tsx";
import { SecretDialog } from "./SecretDialog.tsx";
import { customDateBounds, expiresSoon, expiryLabel, TTL_OPTIONS, type TtlChoice, ttlInput } from "./ttl.ts";

/**
 * Scopes that a new key does not get unless the person selects them. A webhook sends notices to a URL
 * outside Asterra, so the webhook scopes are among them. `mail.share` and `calendar.share` let a key give other
 * people and agents access to the mailbox or the calendar of the person.
 */
const PRIVILEGED: readonly Scope[] = [
	"account.keys",
	"directory.write",
	"mail.share",
	"calendar.share",
	"mail.webhooks",
	"chat.webhooks",
	"drive.webhooks",
	"calendar.webhooks",
	"webhooks.read",
];

/**
 * Where the scopes of a key come from. A key of a person has its own scopes: `allowedScopes` is the list that
 * a new key can hold, and the form offers only the ones that this session also holds, because a credential
 * cannot grant a scope that it does not hold. A key of an agent and a token of a service account have no
 * scopes: each one only proves who the agent is. `scopesFrom` is then the word for the agent in the text of
 * the form. The form offers no scopes, and a row shows none.
 */
type KeyScopes =
	| { allowedScopes: readonly Scope[]; scopesFrom?: undefined }
	| { allowedScopes?: undefined; scopesFrom: "agent" | "account" };

type ApiKeyManagerProps = KeyScopes & {
	/** The key owner. Leave it out for your own keys. */
	principalId?: string;
	heading: string;
	/** A short line under the heading. */
	note?: string;
	/** The word for one key in the text of the form: "key", or "token" for a service account. */
	noun?: "key" | "token";
	/** The lifetime that the form selects first. No end by default. */
	defaultTtl?: TtlChoice;
	/** The people of the directory. When set, the list names who created each key and who revoked it. */
	people?: readonly Principal[];
	/** Called after a key is created or revoked, so a view next to the list can load again. */
	onChange?: () => void;
};

/** How long the old secret works after a rotation, in minutes. */
type OverlapChoice = "0" | "15" | "60" | "1440";

const OVERLAP_OPTIONS: readonly { value: OverlapChoice; label: string }[] = [
	{ value: "0", label: "Now" },
	{ value: "15", label: "In 15 minutes" },
	{ value: "60", label: "In 1 hour" },
	{ value: "1440", label: "In 24 hours" },
];

/** The name of a principal of the directory, or a note for a principal that is not in it. */
function personName(people: readonly Principal[], id: string | null): string {
	if (id === null) return "Unknown";
	return people.find((person) => person.id === id)?.display_name ?? "A deleted member";
}

/** Lists, creates and revokes the API keys of one principal. */
export function ApiKeyManager({
	principalId,
	allowedScopes = [],
	scopesFrom,
	heading,
	note,
	noun = "key",
	defaultTtl = "never",
	people,
	onChange,
}: ApiKeyManagerProps) {
	const headingId = useId();
	const toast = useToast();
	const { whoami } = useSession();
	const offeredScopes = allowedScopes.filter((scope) => whoami.scopes.includes(scope));
	// A key of an agent or a token of a service account only proves who the agent is: it has no scopes.
	const ownScopes = scopesFrom === undefined;
	const [keys, setKeys] = useState<ApiKey[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [created, setCreated] = useState<CreatedApiKey | null>(null);
	const [revoking, setRevoking] = useState<ApiKey | null>(null);
	const [rotating, setRotating] = useState<ApiKey | null>(null);
	const [overlap, setOverlap] = useState<OverlapChoice>("60");
	const [rotated, setRotated] = useState<CreatedApiKey | null>(null);
	const overlapId = useId();

	async function endRotation(key: ApiKey) {
		try {
			await api.call("account.end_api_key_rotation", { key_id: key.id });
			toast({ message: `The old secret of “${key.label}” stopped.` });
			await load();
			onChange?.();
		} catch (caught) {
			toast({ message: `The old secret did not stop. ${errorMessage(caught)}`, tone: "error" });
		}
	}

	const load = useCallback(async () => {
		try {
			const result = await api.call("account.list_api_keys", principalId ? { principal_id: principalId } : {});
			setKeys(result.api_keys);
			setError(null);
		} catch (caught) {
			setError(errorMessage(caught));
		}
	}, [principalId]);

	useEffect(() => {
		void load();
	}, [load]);

	// The keys that work first, then the expired keys, then the revoked keys.
	const active = (keys ?? []).filter((key) => !key.revoked && !key.expired);
	const expired = (keys ?? []).filter((key) => !key.revoked && key.expired);
	const revoked = (keys ?? []).filter((key) => key.revoked);

	return (
		<section className="panel" aria-labelledby={headingId}>
			<header className="panel-heading">
				<h2 id={headingId} className="panel-title">
					{heading}
				</h2>
				{note && <p className="panel-note">{note}</p>}
			</header>
			{error && (
				<p className="form-error" role="alert">
					The keys did not load. {error}
				</p>
			)}
			<div className="panel-card panel-card-list">
				{keys === null && !error && <p className="panel-empty">Loading {noun}s…</p>}
				{keys !== null && keys.length === 0 && (
					<p className="panel-empty">{noun === "token" ? "No tokens yet." : "No API keys yet."}</p>
				)}
				{keys !== null && keys.length > 0 && (
					<div className="table-scroll">
						<table className="table table-rows">
							<caption className="visually-hidden">{heading}</caption>
							<thead>
								<tr>
									<th scope="col">{ownScopes ? "Label and scopes" : "Label"}</th>
									<th scope="col" className="col-optional">
										Created
									</th>
									<th scope="col">Expires</th>
									<th scope="col" className="col-optional">
										Last used
									</th>
									<th scope="col" className="cell-actions">
										<span className="visually-hidden">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{[...active, ...expired, ...revoked].map((key) => (
									<tr key={key.id} className={key.revoked || key.expired ? "row-muted" : undefined}>
										<td>
											<div className="row-title">
												{key.label}
												{key.revoked && <span className="status status-failed">Revoked</span>}
												{!key.revoked && key.expired && <span className="status status-failed">Expired</span>}
												{!key.revoked && !key.expired && expiresSoon(key.expires_at) && (
													<span className="status">Expires soon</span>
												)}
											</div>
											{key.description && <div className="row-note">{key.description}</div>}
											{ownScopes && <div className="row-note cell-scopes">{key.scopes.join(", ")}</div>}
											{people && key.revoked && key.revoked_by && (
												<div className="row-note">Revoked by {personName(people, key.revoked_by)}</div>
											)}
											{key.rotated_at && (
												<div className="row-note" title={fullDate(key.rotated_at)}>
													Rotated {shortDate(key.rotated_at)}
													{people && key.rotated_by ? ` by ${personName(people, key.rotated_by)}` : ""}
												</div>
											)}
											{key.previous_secret_expires_at && (
												<div className="row-note" title={fullDate(key.previous_secret_expires_at)}>
													Old secret works until {fullDate(key.previous_secret_expires_at)}
												</div>
											)}
										</td>
										<td className="cell-date col-optional" title={fullDate(key.created_at)}>
											{shortDate(key.created_at)}
											{people && <div className="row-note">by {personName(people, key.created_by)}</div>}
										</td>
										<td className="cell-date" title={key.expires_at ? fullDate(key.expires_at) : undefined}>
											{key.revoked ? "—" : expiryLabel(key.expires_at)}
										</td>
										<td className="cell-date col-optional">
											{key.last_used_at ? shortDate(key.last_used_at) : "Never"}
										</td>
										<td className="cell-actions">
											<div className="row-actions">
												{key.previous_secret_expires_at && (
													<button
														type="button"
														className="button button-small"
														onClick={() => void endRotation(key)}
														aria-label={`Stop the old secret of ${noun} ${key.label} now`}
													>
														Stop old secret now
													</button>
												)}
												{!key.revoked && !key.expired && !key.previous_secret_expires_at && (
													<button
														type="button"
														className="button button-small"
														onClick={() => {
															setOverlap("60");
															setRotating(key);
														}}
														aria-label={`Rotate ${noun} ${key.label}`}
													>
														Rotate
													</button>
												)}
												{!key.revoked && (
													<button
														type="button"
														className="button button-small button-danger-outline"
														onClick={() => setRevoking(key)}
														aria-label={`Revoke ${noun} ${key.label}`}
													>
														Revoke
													</button>
												)}
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
				<CreateKeyForm
					principalId={principalId}
					allowedScopes={offeredScopes}
					narrowed={offeredScopes.length < allowedScopes.length}
					scopesFrom={scopesFrom}
					noun={noun}
					defaultTtl={defaultTtl}
					onCreated={(key) => {
						setCreated(key);
						void load();
						onChange?.();
					}}
				/>
			</div>
			{created && (
				<SecretDialog
					apiKey={created}
					title={noun === "token" ? "Copy the new token" : undefined}
					onClose={() => setCreated(null)}
				/>
			)}
			{rotating && (
				<ConfirmDialog
					title={`Rotate this ${noun}?`}
					confirmLabel="Rotate"
					onClose={() => setRotating(null)}
					onConfirm={async () => {
						const result = await api.call("account.rotate_api_key", {
							key_id: rotating.id,
							overlap_minutes: Number(overlap),
						});
						setRotated(result.api_key);
						await load();
						onChange?.();
					}}
				>
					<p>
						<strong>{rotating.label}</strong> gets a new secret. It keeps its {ownScopes ? "scopes and its end" : "end"}
						. Change the secret in each script before the old one stops.
					</p>
					<div className="field">
						<label htmlFor={overlapId} className="field-label">
							The old secret stops
						</label>
						<Select id={overlapId} value={overlap} options={OVERLAP_OPTIONS} onChange={setOverlap} />
					</div>
				</ConfirmDialog>
			)}
			{rotated && (
				<SecretDialog
					apiKey={rotated}
					title={noun === "token" ? "Copy the new secret of the token" : "Copy the new secret of the key"}
					onClose={() => setRotated(null)}
				>
					<p className="field-hint">
						{rotated.previous_secret_expires_at
							? `The old secret works until ${fullDate(rotated.previous_secret_expires_at)}.`
							: "The old secret stopped."}
					</p>
				</SecretDialog>
			)}
			{revoking && (
				<ConfirmDialog
					title={`Revoke this ${noun}?`}
					confirmLabel={`Revoke ${noun}`}
					danger
					onClose={() => setRevoking(null)}
					onConfirm={async () => {
						await api.call("account.revoke_api_key", { key_id: revoking.id });
						toast({ message: `${noun === "token" ? "Token" : "Key"} “${revoking.label}” revoked.` });
						await load();
						onChange?.();
					}}
				>
					<p>
						Revoke <strong>{revoking.label}</strong>? Each call with this {noun} fails at once. You cannot undo this.
					</p>
				</ConfirmDialog>
			)}
		</section>
	);
}

function CreateKeyForm({
	principalId,
	allowedScopes,
	narrowed,
	noun,
	defaultTtl,
	scopesFrom,
	onCreated,
}: {
	principalId: string | undefined;
	allowedScopes: readonly Scope[];
	/** True when this session holds fewer scopes than the key owner can have. */
	narrowed: boolean;
	noun: "key" | "token";
	defaultTtl: TtlChoice;
	/** Set for a key of an agent or a token of a service account: it only proves who the agent is, and the form offers no scopes. */
	scopesFrom: "agent" | "account" | undefined;
	onCreated: (key: CreatedApiKey) => void;
}) {
	const [label, setLabel] = useState("");
	const [description, setDescription] = useState("");
	const [ttl, setTtl] = useState<TtlChoice>(defaultTtl);
	const [customDate, setCustomDate] = useState("");
	const [scopes, setScopes] = useState<ReadonlySet<Scope>>(
		() => new Set(allowedScopes.filter((scope) => !PRIVILEGED.includes(scope))),
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const ids = { label: useId(), description: useId(), ttl: useId(), ttlHint: useId(), date: useId() };
	const bounds = customDateBounds(Date.now());

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!label.trim()) {
			setError(`Enter a label for the ${noun}.`);
			return;
		}
		if (scopesFrom === undefined && scopes.size === 0) {
			setError("Select at least one scope.");
			return;
		}
		const lifetime = ttlInput(ttl, customDate);
		if (typeof lifetime === "string") {
			setError(lifetime);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const result = await api.call("account.create_api_key", {
				label: label.trim(),
				// A key of an agent or a service account takes no scopes: it only proves who the agent is.
				...(scopesFrom === undefined ? { scopes: allowedScopes.filter((scope) => scopes.has(scope)) } : {}),
				...(description.trim() ? { description: description.trim() } : {}),
				...lifetime,
				...(principalId ? { principal_id: principalId } : {}),
			});
			setLabel("");
			setDescription("");
			onCreated(result.api_key);
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	function toggle(scope: Scope) {
		setScopes((current) => {
			const next = new Set(current);
			if (next.has(scope)) next.delete(scope);
			else next.add(scope);
			return next;
		});
	}

	return (
		<form className="panel-form panel-form-divided" onSubmit={submit} noValidate>
			<div className="field">
				<label htmlFor={ids.label} className="field-label">
					New {noun} label
				</label>
				<input
					id={ids.label}
					className="input"
					value={label}
					maxLength={API_KEY_LIMITS.labelChars}
					placeholder={noun === "token" ? "For example: GitHub Actions" : "For example: laptop CLI"}
					onChange={(event) => setLabel(event.target.value)}
					disabled={busy}
				/>
			</div>
			<div className="field">
				<label htmlFor={ids.description} className="field-label">
					Description (optional)
				</label>
				<input
					id={ids.description}
					className="input"
					value={description}
					maxLength={API_KEY_LIMITS.descriptionChars}
					placeholder="What uses it, and who to ask about it"
					onChange={(event) => setDescription(event.target.value)}
					disabled={busy}
				/>
			</div>
			<div className="field">
				<label htmlFor={ids.ttl} className="field-label">
					Expires
				</label>
				<Select
					id={ids.ttl}
					value={ttl}
					options={TTL_OPTIONS}
					onChange={setTtl}
					aria-describedby={ids.ttlHint}
					disabled={busy}
				/>
				<p id={ids.ttlHint} className="field-hint">
					{ttl === "never"
						? `The ${noun} works until somebody revokes it.`
						: `The ${noun} stops by itself at that time. The webhooks and other lasting effects that it made stop with it. You can revoke it before.`}
				</p>
			</div>
			{ttl === "custom" && (
				<div className="field">
					<label htmlFor={ids.date} className="field-label">
						Last day
					</label>
					<input
						id={ids.date}
						className="input"
						type="date"
						value={customDate}
						min={bounds.min}
						max={bounds.max}
						onChange={(event) => setCustomDate(event.target.value)}
						disabled={busy}
					/>
				</div>
			)}
			{scopesFrom !== undefined ? (
				<p className="field-hint">
					The {noun} only proves who the {scopesFrom} is. Each mailbox, room and drive decides what the {scopesFrom} can
					do there. Use one {noun} for each system, so that you can rotate or revoke it alone.
				</p>
			) : (
				<fieldset className="scope-list">
					<legend className="field-label">Scopes</legend>
					{narrowed && (
						<p className="field-hint">
							This session does not hold all scopes. A new key can hold only the scopes that this session holds.
						</p>
					)}
					{allowedScopes.map((scope) => (
						<label key={scope} className="check-row">
							<input
								type="checkbox"
								className="checkbox"
								checked={scopes.has(scope)}
								onChange={() => toggle(scope)}
								disabled={busy}
							/>
							<span>
								<code>{scope}</code>
								<span className="check-hint">{SCOPES[scope]}</span>
							</span>
						</label>
					))}
				</fieldset>
			)}
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
			<button type="submit" className="button button-primary" disabled={busy}>
				{busy ? "Creating…" : `Create ${noun}`}
			</button>
		</form>
	);
}
