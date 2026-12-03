import { AI_MODELS, type AiConnectionTest, type AiSettings } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { Select } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";
import { AiUsage } from "./AiUsage.tsx";
import { type AiDraft, draftOf, featureModel, notReadyText, settingsPatch } from "./aiModel.ts";
import { SavedSecret } from "./SavedSecret.tsx";

/** A switch: a button with role="switch", and a label and a hint next to it. */
function Switch(props: {
	checked: boolean;
	onChange: (checked: boolean) => void;
	label: string;
	hint?: string | null;
	disabled?: boolean;
}) {
	const labelId = useId();
	const hintId = useId();
	return (
		<div className="switch-row">
			<button
				type="button"
				role="switch"
				className="switch"
				aria-checked={props.checked}
				aria-labelledby={labelId}
				aria-describedby={props.hint ? hintId : undefined}
				onClick={() => props.onChange(!props.checked)}
				disabled={props.disabled}
			/>
			<span className="switch-text">
				<span id={labelId} className="switch-label">
					{props.label}
				</span>
				{props.hint && (
					<span id={hintId} className="check-hint">
						{props.hint}
					</span>
				)}
			</span>
		</div>
	);
}

function testResultText(result: AiConnectionTest): string {
	if (result.ok) return `The gateway answered in ${result.latency_ms} ms with ${result.model}.`;
	switch (result.reason) {
		case "no_gateway":
			return "Enter and save the account ID and the gateway ID first.";
		case "no_token":
			return "Enter and save the API token of the gateway first.";
		case "timeout":
			return "The gateway did not answer in 20 seconds.";
		case "http":
			if (result.status === null) return result.detail ?? "The request did not reach the gateway.";
			return `The gateway refused the request (HTTP ${result.status}).${result.detail ? ` ${result.detail}` : ""}`;
		default:
			return "The answer of the gateway was not valid.";
	}
}

/**
 * Admin › AI. An owner or an admin connects the AI Gateway of the Cloudflare account, turns on AI,
 * chooses the Workers AI models and the model of each feature, sets the features that new mailboxes start
 * with, and sets the monthly budget. The usage of the month shows below the settings.
 */
export function AiSection() {
	const [saved, setSaved] = useState<AiSettings | null>(null);
	const [draft, setDraft] = useState<AiDraft | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [test, setTest] = useState<AiConnectionTest | null>(null);
	const [usageVersion, setUsageVersion] = useState(0);
	const [replacingToken, setReplacingToken] = useState(false);
	const toast = useToast();
	const ids = {
		connection: useId(),
		account: useId(),
		gateway: useId(),
		gatewayHint: useId(),
		token: useId(),
		tokenHint: useId(),
		testResult: useId(),
		models: useId(),
		features: useId(),
		featureModel: useId(),
		signinModel: useId(),
		budget: useId(),
		budgetHint: useId(),
	};

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const settings = await api.call("ai.get_settings");
			setSaved(settings);
			setDraft(draftOf(settings));
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (loadError && !saved) {
		return (
			<section className="panel">
				<div className="panel-card panel-form" role="alert">
					<p>The AI settings did not load. {loadError}</p>
					<button type="button" className="button" onClick={() => void load()}>
						Try again
					</button>
				</div>
			</section>
		);
	}
	if (!saved || !draft) return <p className="panel-card panel-empty">Loading the AI settings…</p>;

	const change = (patch: Partial<AiDraft>) => setDraft({ ...draft, ...patch });
	const checked = settingsPatch(saved, draft);
	const dirty = !checked.ok || Object.keys(checked.patch).length > 0;
	const allowed = AI_MODELS.filter((model) => draft.allowedModels.includes(model.id));
	const autoModel = featureModel(draft, "autoLabel");
	const signinModel = featureModel(draft, "signinCode");
	// The test uses the saved settings. Thus it waits for a save of a complete connection.
	const testBlocked = dirty
		? "Save the changes to test the connection."
		: !saved.account_id || !saved.gateway_id || !saved.token_source
			? "Save the account ID, the gateway ID and the API token to test the connection."
			: null;

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!saved || !draft) return;
		const result = settingsPatch(saved, draft);
		if (!result.ok) return setError(result.error);
		if (Object.keys(result.patch).length === 0) return;
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("ai.update_settings", result.patch);
			setSaved(next);
			setDraft(draftOf(next));
			setReplacingToken(false);
			// A result of the old settings no longer applies.
			setTest(null);
			setUsageVersion((value) => value + 1);
			toast({ message: "AI settings saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	async function runTest() {
		setTesting(true);
		setTest(null);
		try {
			setTest(await api.call("ai.test_connection", {}));
			setUsageVersion((value) => value + 1);
		} catch (caught) {
			setTest({
				ok: false,
				status: null,
				latency_ms: 0,
				model: null,
				reason: "bad_response",
				detail: errorMessage(caught),
			});
		} finally {
			setTesting(false);
		}
	}

	const notReady = notReadyText(saved.not_ready_reason);

	return (
		<>
			<section className="panel">
				<div className="panel-heading">
					<p className="panel-intro">
						Use AI from Workers AI through the Cloudflare AI Gateway of your account. The AI stays in your Cloudflare
						account, and the budget stops it each month.
					</p>
					<p className="panel-note">
						Create an AI Gateway and an API token in the Cloudflare dashboard, and enter them below. The self-hosting
						guide has the steps.
					</p>
				</div>
				<div className={saved.ready ? "notice notice-ok" : "notice notice-warning"} role="status">
					<Icon
						name={saved.ready ? "check" : "warning"}
						size={16}
						className={saved.ready ? "notice-icon notice-icon-ok" : "notice-icon"}
					/>
					<span>{saved.ready ? "AI is ready. Features that are on can use it." : notReady}</span>
				</div>
				<form className="panel-card panel-form" onSubmit={save} noValidate>
					<fieldset className="ai-fieldset" aria-labelledby={ids.connection}>
						<h2 id={ids.connection} className="panel-title">
							Connection
						</h2>
						<div className="field">
							<label htmlFor={ids.account} className="field-label">
								Cloudflare account ID
							</label>
							<input
								id={ids.account}
								className="input input-mono"
								type="text"
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder="0123456789abcdef0123456789abcdef"
								value={draft.accountId}
								onChange={(event) => change({ accountId: event.target.value })}
								disabled={busy}
							/>
						</div>
						<div className="field">
							<label htmlFor={ids.gateway} className="field-label">
								AI Gateway ID
							</label>
							<input
								id={ids.gateway}
								className="input input-mono"
								type="text"
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder="default"
								value={draft.gatewayId}
								onChange={(event) => change({ gatewayId: event.target.value })}
								aria-describedby={ids.gatewayHint}
								disabled={busy}
							/>
							<p id={ids.gatewayHint} className="field-hint">
								If you did not create a gateway, use default. Cloudflare creates the gateway default at its first
								request. Thus the dashboard shows it only after Test connection.
							</p>
						</div>
						<div className="field">
							<label htmlFor={ids.token} className="field-label">
								API token
							</label>
							{saved.token_source === "settings" && !replacingToken ? (
								<SavedSecret
									savedText="A token is saved. Asterra never shows it again."
									removing={draft.removeToken}
									removingText="The token goes when you save."
									keepLabel="Keep the token"
									replaceLabel="Replace the API token"
									removeLabel="Remove the API token"
									disabled={busy}
									onReplace={() => setReplacingToken(true)}
									onRemove={() => change({ removeToken: true })}
									onKeep={() => change({ removeToken: false })}
								/>
							) : (
								<input
									id={ids.token}
									className="input input-mono"
									type="password"
									autoComplete="new-password"
									autoCapitalize="none"
									spellCheck={false}
									placeholder={saved.token_source === "settings" ? "Paste the new token" : "Paste the token"}
									value={draft.token}
									onChange={(event) => change({ token: event.target.value })}
									aria-describedby={ids.tokenHint}
									disabled={busy}
								/>
							)}
							{replacingToken && (
								<div>
									<button
										type="button"
										className="button button-small"
										onClick={() => {
											setReplacingToken(false);
											change({ token: "" });
										}}
										disabled={busy}
									>
										Keep the saved token
									</button>
								</div>
							)}
							{/* The hint is for a new token. A saved token has its own hint. */}
							{(saved.token_source !== "settings" || replacingToken) && (
								<p id={ids.tokenHint} className="field-hint">
									{saved.token_source === "secret"
										? "The Worker secret AI_GATEWAY_TOKEN is in use. A token saved here replaces it."
										: "A token with the permissions Workers AI: Read and AI Gateway: Run, for this account only."}
								</p>
							)}
						</div>
					</fieldset>

					<Switch
						checked={draft.enabled}
						onChange={(enabled) => change({ enabled })}
						label="Use AI in this organization"
						hint="When AI is off, no feature calls the gateway."
						disabled={busy}
					/>

					<fieldset className="ai-fieldset">
						<legend id={ids.models} className="panel-title">
							Allowed models
						</legend>
						<p className="field-hint">
							Workers AI models only. Prices are for 1 million tokens, from Cloudflare in {saved.price_date}.
						</p>
						<div className="scope-list">
							{AI_MODELS.map((model) => {
								const on = draft.allowedModels.includes(model.id);
								return (
									<label key={model.id} className="check-row">
										<input
											type="checkbox"
											className="checkbox"
											checked={on}
											onChange={() =>
												change({
													allowedModels: on
														? draft.allowedModels.filter((id) => id !== model.id)
														: [...draft.allowedModels, model.id],
												})
											}
											disabled={busy}
										/>
										<span>
											{model.name}
											{model.recommended && <span className="chip chip-small ai-chip">Recommended</span>}
											<span className="check-hint">
												${model.input} in · ${model.output} out
											</span>
										</span>
									</label>
								);
							})}
						</div>
					</fieldset>

					<fieldset className="ai-fieldset" aria-labelledby={ids.features}>
						<h2 id={ids.features} className="panel-title">
							Features
						</h2>
						<Switch
							checked={draft.autoLabelEnabled}
							onChange={(autoLabelEnabled) => change({ autoLabelEnabled })}
							label="Inbox auto labels"
							hint="Each person turns on auto labels for their mailbox in Mail. Rules from the headers apply first, so most bulk mail costs nothing."
							disabled={busy}
						/>
						<div className="field">
							<label htmlFor={ids.featureModel} className="field-label">
								Model for inbox auto labels
							</label>
							<Select
								id={ids.featureModel}
								value={autoModel ?? ""}
								placeholder="Allow a model first"
								options={allowed.map((model) => ({ value: model.id, label: model.name }))}
								onChange={(value) => change({ autoLabelModel: value })}
								disabled={busy || allowed.length === 0}
							/>
						</div>
						<Switch
							checked={draft.signinCodeEnabled}
							onChange={(signinCodeEnabled) => change({ signinCodeEnabled })}
							label="Sign-in codes"
							hint="Each person turns on the copy button in Mail. A button in the mail list copies the code of a sign-in mail and archives it. Rules find most codes, so most mail costs nothing."
							disabled={busy}
						/>
						<div className="field">
							<label htmlFor={ids.signinModel} className="field-label">
								Model for sign-in codes
							</label>
							<Select
								id={ids.signinModel}
								value={signinModel ?? ""}
								placeholder={allowed.length === 0 ? "Allow a model first" : "Choose a model"}
								options={allowed.map((model) => ({ value: model.id, label: model.name }))}
								onChange={(value) => change({ signinCodeModel: value })}
								disabled={busy || allowed.length === 0}
							/>
						</div>
					</fieldset>

					<fieldset className="ai-fieldset">
						<legend className="panel-title">New mailboxes</legend>
						<p className="field-hint">
							The features to turn on in each new mailbox of a person and each new team mailbox. Mailboxes that exist do
							not change, and people can turn a feature off in Mail. Agents start with each feature off.
						</p>
						<div className="scope-list">
							<label className="check-row">
								<input
									type="checkbox"
									className="checkbox"
									checked={draft.autoLabelNewMailboxes}
									onChange={(event) => change({ autoLabelNewMailboxes: event.target.checked })}
									disabled={busy}
								/>
								<span>
									Inbox auto labels
									{!draft.autoLabelEnabled && (
										<span className="check-hint">The feature is off, so it does nothing until you turn it on.</span>
									)}
								</span>
							</label>
							<label className="check-row">
								<input
									type="checkbox"
									className="checkbox"
									checked={draft.signinCodeNewMailboxes}
									onChange={(event) => change({ signinCodeNewMailboxes: event.target.checked })}
									disabled={busy}
								/>
								<span>
									Sign-in codes
									{!draft.signinCodeEnabled && (
										<span className="check-hint">The feature is off, so it does nothing until you turn it on.</span>
									)}
								</span>
							</label>
						</div>
					</fieldset>

					<div className="field">
						<label htmlFor={ids.budget} className="field-label">
							Monthly budget (USD)
						</label>
						<input
							id={ids.budget}
							className="input"
							type="number"
							inputMode="decimal"
							min="0.01"
							step="0.01"
							value={draft.budget}
							onChange={(event) => change({ budget: event.target.value })}
							aria-describedby={ids.budgetHint}
							disabled={busy}
						/>
						<p id={ids.budgetHint} className="field-hint">
							AI stops when the estimate for the month reaches the budget. Labels from rules continue.
						</p>
					</div>

					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<div className="form-actions">
						<button type="submit" className="button button-primary" disabled={busy || !dirty}>
							{busy ? "Please wait…" : "Save AI settings"}
						</button>
						<button
							type="button"
							className="button"
							onClick={() => void runTest()}
							disabled={testing || busy || testBlocked !== null}
							aria-describedby={ids.testResult}
						>
							{testing ? "Testing…" : "Test connection"}
						</button>
						{dirty && (
							<button
								type="button"
								className="button"
								onClick={() => {
									setDraft(draftOf(saved));
									setReplacingToken(false);
									setError(null);
								}}
								disabled={busy}
							>
								Discard changes
							</button>
						)}
					</div>
					<p id={ids.testResult} className="ai-test-result" aria-live="polite">
						{testBlocked ??
							(test && (
								<span>
									<Icon
										name={test.ok ? "check" : "warning"}
										size={14}
										className={test.ok ? "ai-test-icon ai-test-icon-ok" : "ai-test-icon ai-test-icon-failed"}
									/>{" "}
									{testResultText(test)}
								</span>
							))}
					</p>
				</form>
			</section>
			<AiUsage refresh={usageVersion} />
		</>
	);
}
