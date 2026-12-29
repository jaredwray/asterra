import {
	type AutoLabelSettings,
	MAIL_LIMITS,
	MAILBOX_DELEGATE_LIMITS,
	type Mailbox,
	type MailboxDelegate,
	type MailboxKind,
	type MailSettings,
	type Principal,
	type ScreenerMode,
	type SigninCodeSettings,
	type TeamMailbox,
} from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { EVERYONE, openKindsText } from "../../lib/generalAccess.ts";
import { Icon } from "../../lib/icons.tsx";
import { useOpenWork } from "../../lib/openWork.ts";
import { Link, navigate } from "../../lib/router.tsx";
import { Select } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";
import { useOnChange } from "../../lib/useOnChange.ts";
import { usePrincipals } from "../../lib/usePrincipals.ts";
import { adminPath, INBOX_PATH, screenerPath, viewPath } from "../../routes.ts";
import { SearchBox } from "../../shell/SearchBox.tsx";
import { type AccessEditorText, MailboxAccessEditor } from "../admin/MailboxAccessEditor.tsx";
import { memberScopes, scopesText } from "../admin/mailboxScopes.ts";
import { SharedMailboxAccess } from "../admin/SharedMailboxAccess.tsx";
import { byName, MembersPart } from "../admin/SharedMailboxPanel.tsx";
import { isOrgAdmin, useSession } from "../auth/session.tsx";
import { AutoLabelsEditor } from "./AutoLabelsEditor.tsx";
import {
	autoDeleteOptions,
	autoDeleteState,
	type MailboxDraft,
	mailboxChange,
	mailboxChanged,
	mailboxDraftOf,
	mailboxWarning,
} from "./autoDelete.ts";
import { signinUnavailableText, unavailableText } from "./autoLabels.ts";
import type { MailboxSettings as MailboxSettingsData } from "./data.ts";
import { AgentMailboxApprovals, OwnRule, SenderApprovals } from "./MailboxApprovals.tsx";
import { mailboxInput } from "./mailbox.tsx";
import { defaultFromId, type FromOption, type MailboxRights, mailboxKey } from "./mailboxNav.ts";
import { Panel } from "./SettingsPanel.tsx";
import { screenerModeOptions } from "./screener.ts";
import { approversText, type SenderRow, type SenderRule, senderRows } from "./sendApproval.ts";

/** The mailbox of the settings view, as the person sees it. `id` is null for the own mailbox of the person. */
export interface SettingsMailbox {
	id: string | null;
	kind: MailboxKind;
	address: string;
	display_name: string;
}

export interface MailboxSettingsProps {
	mailbox: SettingsMailbox;
	/** The title of the view, with the name of a team mailbox or an agent mailbox in front. */
	title: string;
	rights: MailboxRights;
	/** The mailboxes that the person can use. Null while they load. */
	mailboxes: readonly Mailbox[] | null;
	/** The addresses that the person can send from (`fromOptions`), for the default From of the mailbox. */
	senders: readonly FromOption[];
	/** Grows when the mailbox changes, for example after a change of the auto labels. */
	refreshKey: number;
	/** Called with the settings that a save returned, so the next draft has the new signature. */
	onSettingsSaved: (settings: MailboxSettingsData) => void;
	/** Called with the mail settings of the person that a save returned, so the next draft has the new From. */
	onMailSettingsSaved: (settings: MailSettings) => void;
	/** Called after a change of the members of a team mailbox, so the rights of the person load again. */
	onMembersChanged: () => void;
	/** Called after a change that can change the labels of the mailbox. */
	onChanged: () => void;
}

/**
 * The settings view of the open mailbox (`/mail/settings`, or under the path of a team or agent mailbox),
 * from the gear in the header of Mail: AI, the Screener, auto delete, who can use the mailbox, whose mail needs an approval,
 * the default From address of the person in the mailbox, and the signature. It replaces the list in the main pane, next to the sidebar. Each section saves on its own.
 */
export function MailboxSettings(props: MailboxSettingsProps) {
	const { mailbox } = props;
	const name = mailbox.id === null ? "your mailbox" : mailbox.display_name;
	const inbox = viewPath({ kind: "system", view: "inbox" }, mailbox.id);
	return (
		<main id="main" className="mail-main" tabIndex={-1}>
			<div className="toolbar">
				<Link to={inbox} className="icon-button" aria-label="Back to the inbox" title="Back to the inbox">
					<Icon name="back" />
				</Link>
				<div className="page-title">
					<Icon name="settings" />
					<h1 className="toolbar-title">{props.title}</h1>
				</div>
				<span className="toolbar-spacer" />
				<SearchBox product="mail" query="" mailboxId={mailbox.id} />
			</div>
			<div className="mail-scroll">
				<div className="page mailbox-settings">
					<p className="panel-intro">
						The settings of {name}
						{mailbox.address && ` (${mailbox.address})`}.
					</p>
					<AiSection {...props} />
					<InboxSplitsSection {...props} />
					<ScreenerSection
						mailbox={mailbox}
						rights={props.rights}
						onSaved={props.onSettingsSaved}
						onChanged={props.onChanged}
					/>
					<AutoDeleteSection mailbox={mailbox} rights={props.rights} onSaved={props.onSettingsSaved} />
					<AccessSection mailbox={mailbox} rights={props.rights} onMembersChanged={props.onMembersChanged} />
					<DefaultSection
						mailbox={mailbox}
						rights={props.rights}
						mailboxes={props.mailboxes}
						senders={props.senders}
						onSaved={props.onMailSettingsSaved}
					/>
					<SignatureSection mailbox={mailbox} rights={props.rights} onSaved={props.onSettingsSaved} />
				</div>
			</div>
		</main>
	);
}

/** The load state of one section: the data, or the error of its last load. */
function useLoad<T>(load: () => Promise<T>) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const reload = useCallback(async () => {
		setError(null);
		try {
			setData(await load());
		} catch (caught) {
			setError(errorMessage(caught));
		}
	}, [load]);
	useEffect(() => {
		void reload();
	}, [reload]);
	return { data, setData, error, setError, reload };
}

/** The text and the button of a section that did not load. */
function LoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
	return (
		<div role="alert">
			<p className="form-error">{error}</p>
			<button type="button" className="button button-small" onClick={onRetry}>
				Try again
			</button>
		</div>
	);
}

/**
 * True when the person can change the settings of the mailbox: the signature, the Screener and AI. The person
 * needs `mail.modify` there. In the mailbox of a different person, only its owner changes them.
 */
function canChangeSettings(mailbox: SettingsMailbox, rights: MailboxRights): boolean {
	return rights.modify && mailbox.kind !== "delegated";
}

/** Why the person cannot change a setting of the mailbox. `what` names what their access does not let them change. */
function settingsLockedText(mailbox: SettingsMailbox, what: string): string {
	if (mailbox.kind === "agent") return "You can only read the mailbox of an agent.";
	if (mailbox.kind === "delegated") return `Only ${mailbox.display_name} changes the settings of this mailbox.`;
	return `Your access does not let you change ${what}.`;
}

/**
 * AI in the mailbox: inbox auto labels (`mail.update_auto_labels`) and the copy button for sign-in codes
 * (`mail.update_signin_codes`). When auto labels are on, their editor comes below their check box. The
 * organization must also turn on AI and each feature.
 */
function AiSection({ mailbox, rights, refreshKey, onChanged }: MailboxSettingsProps) {
	const { whoami } = useSession();
	const canChange = canChangeSettings(mailbox, rights);
	const toast = useToast();
	const load = useCallback(() => api.call("mail.get_auto_labels", mailboxInput(mailbox.id)), [mailbox.id]);
	const { data: settings, setData, error, setError, reload } = useLoad<AutoLabelSettings>(load);
	const [busy, setBusy] = useState(false);
	const unavailable = settings ? unavailableText(settings) : null;

	// A change of the mailbox grows refreshKey, so the section shows the saved settings.
	useOnChange(refreshKey, () => void reload());

	async function toggle(enabled: boolean) {
		setBusy(true);
		setError(null);
		try {
			setData(await api.call("mail.update_auto_labels", { ...mailboxInput(mailbox.id), enabled }));
			onChanged();
			toast({ message: enabled ? "Inbox auto labels are on." : "Inbox auto labels are off." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Panel title="AI features">
			{!settings && !error && <p className="field-hint">Loading…</p>}
			{!settings && error && <LoadError error={error} onRetry={() => void reload()} />}
			{settings && (
				<>
					{unavailable && (
						<p className="notice notice-warning" role="status">
							<Icon name="info" size={16} className="notice-icon" />
							<span>
								{unavailable} {isOrgAdmin(whoami.principal) && <Link to={adminPath("ai")}>Open Admin › AI</Link>}
							</span>
						</p>
					)}
					<label className="check-row">
						<input
							type="checkbox"
							className="checkbox"
							checked={settings.enabled}
							onChange={() => void toggle(!settings.enabled)}
							disabled={busy || !canChange}
						/>
						<span>
							Inbox auto labels
							<span className="check-hint">
								Inbox auto labels sort new mail with labels such as Important, Needs reply and Marketing. Rules from the
								mail headers apply first. A Workers AI model in the AI Gateway of your organization decides the rest.
								Remove a wrong label or add the right one, and auto labels learn from it.
								{mailbox.kind === "team" && " These settings are for each person who uses this shared mailbox."}
							</span>
						</span>
					</label>
					{!canChange && <p className="field-hint">{settingsLockedText(mailbox, "this mailbox")}</p>}
					{settings.enabled && canChange && (
						<AutoLabelsEditor
							mailboxId={mailbox.id}
							settings={settings}
							onSettings={setData}
							onReload={reload}
							onChanged={onChanged}
						/>
					)}
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
				</>
			)}
			<SigninCodesRow mailbox={mailbox} canChange={canChange} refreshKey={refreshKey} onChanged={onChanged} />
		</Panel>
	);
}

/** The check box of the copy button for sign-in codes, in the panel AI features. */
function SigninCodesRow({
	mailbox,
	canChange,
	refreshKey,
	onChanged,
}: {
	mailbox: SettingsMailbox;
	canChange: boolean;
	refreshKey: number;
	onChanged: () => void;
}) {
	const { whoami } = useSession();
	const toast = useToast();
	const load = useCallback(() => api.call("mail.get_signin_codes", mailboxInput(mailbox.id)), [mailbox.id]);
	const { data: settings, setData, error, setError, reload } = useLoad<SigninCodeSettings>(load);
	const [busy, setBusy] = useState(false);
	const unavailable = settings ? signinUnavailableText(settings) : null;

	useOnChange(refreshKey, () => void reload());

	async function toggle(enabled: boolean) {
		setBusy(true);
		setError(null);
		try {
			setData(await api.call("mail.update_signin_codes", { ...mailboxInput(mailbox.id), enabled }));
			onChanged();
			toast({ message: enabled ? "Sign-in codes are on." : "Sign-in codes are off." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	if (!settings) {
		return error ? <LoadError error={error} onRetry={() => void reload()} /> : null;
	}
	return (
		<>
			{unavailable && settings.enabled && (
				<p className="notice notice-warning" role="status">
					<Icon name="info" size={16} className="notice-icon" />
					<span>
						{unavailable} {isOrgAdmin(whoami.principal) && <Link to={adminPath("ai")}>Open Admin › AI</Link>}
					</span>
				</p>
			)}
			<label className="check-row">
				<input
					type="checkbox"
					className="checkbox"
					checked={settings.enabled}
					onChange={() => void toggle(!settings.enabled)}
					disabled={busy || !canChange}
				/>
				<span>
					Copy button for sign-in codes
					<span className="check-hint">
						When new mail holds a sign-in or verification code, the mail list shows the code on a button for{" "}
						{MAIL_LIMITS.signinCodeMinutes} minutes. Select it to copy the code and archive the conversation. Rules find
						most codes. When they are not sure, a Workers AI model picks the code. Spam and held mail are never
						examined.
						{!settings.available &&
							!settings.enabled &&
							" An owner or an admin must also turn on the feature in Admin › AI."}
					</span>
				</span>
			</label>
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</>
	);
}

/**
 * The tabs of the split inbox (`mail.update_inbox_splits`): the label splits in order. Other comes last on its own.
 * The members of a shared mailbox share them.
 */
function InboxSplitsSection({ mailbox, rights, refreshKey, onChanged }: MailboxSettingsProps) {
	const canChange = canChangeSettings(mailbox, rights);
	const toast = useToast();
	const load = useCallback(
		() =>
			Promise.all([
				api.call("mail.get_inbox_splits", mailboxInput(mailbox.id)),
				api.call("mail.list_labels", mailboxInput(mailbox.id)),
			]).then(([splits, { labels }]) => ({ splits, labels })),
		[mailbox.id],
	);
	const { data, setData, error, setError, reload } = useLoad(load);
	const [busy, setBusy] = useState(false);

	// A change of the auto labels can change the default splits.
	useOnChange(refreshKey, () => void reload());

	const labelIds = (data?.splits.splits ?? []).flatMap((split) => (split.label_id ? [split.label_id] : []));
	const titleOf = (id: string) =>
		id === "IMPORTANT"
			? "Important"
			: id === "STARRED"
				? "Starred"
				: (data?.labels.find((label) => label.id === id)?.name ?? id);
	const choices = (data?.labels ?? [])
		.filter((label) => label.type === "user" || label.id === "IMPORTANT" || label.id === "STARRED")
		.filter((label) => !labelIds.includes(label.id))
		.map((label) => ({ value: label.id, label: titleOf(label.id) }));

	async function save(next: string[] | null, message: string) {
		if (!data) return;
		setBusy(true);
		setError(null);
		try {
			const splits = await api.call("mail.update_inbox_splits", { ...mailboxInput(mailbox.id), label_ids: next });
			setData({ ...data, splits });
			onChanged();
			toast({ message });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Panel title="Inbox splits">
			{!data && !error && <p className="field-hint">Loading…</p>}
			{!data && error && <LoadError error={error} onRetry={() => void reload()} />}
			{data && (
				<>
					<p className="field-hint">
						The inbox shows a tab for each split, then a tab Other for the rest. A conversation is in the first split
						whose label it has.
						{!data.splits.customized &&
							" This mailbox uses the default: Important and Needs reply, when AI labels them."}
						{mailbox.kind === "team" && " The splits are for each person who uses this shared mailbox."}
					</p>
					{labelIds.length > 0 ? (
						<ol className="split-list">
							{labelIds.map((id, index) => (
								<li key={id} className="split-list-row">
									<span>
										{index + 1}. {titleOf(id)}
									</span>
									{canChange && (
										<button
											type="button"
											className="button button-small"
											disabled={busy}
											aria-label={`Remove the split ${titleOf(id)}`}
											onClick={() =>
												void save(
													labelIds.filter((other) => other !== id),
													"Split removed.",
												)
											}
										>
											Remove
										</button>
									)}
								</li>
							))}
						</ol>
					) : (
						<p className="field-hint">The inbox has no split.</p>
					)}
					{canChange ? (
						<div className="split-list-actions">
							{choices.length > 0 && labelIds.length < MAIL_LIMITS.inboxSplits && (
								<span className="label-picker">
									<Select
										className="label-select"
										label="Add a split"
										icon="plus"
										value=""
										placeholder="Add a split…"
										options={choices}
										disabled={busy}
										onChange={(id) => void save([...labelIds, id], "Split added.")}
									/>
								</span>
							)}
							{data.splits.customized && (
								<button
									type="button"
									className="button button-small"
									disabled={busy}
									onClick={() => void save(null, "The inbox uses the default splits.")}
								>
									Use the default
								</button>
							)}
						</div>
					) : (
						<p className="field-hint">{settingsLockedText(mailbox, "the splits of this mailbox")}</p>
					)}
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
				</>
			)}
		</Panel>
	);
}

/**
 * The Screener of the mailbox (`screener` of `mail.update_mailbox_settings`): follow the default of the
 * organization, or turn it on or off. The members of a shared mailbox share it. The mailbox of an agent has
 * no Screener.
 */
function ScreenerSection({
	mailbox,
	rights,
	onSaved,
	onChanged,
}: {
	mailbox: SettingsMailbox;
	rights: MailboxRights;
	onSaved: (settings: MailboxSettingsData) => void;
	onChanged: () => void;
}) {
	const toast = useToast();
	const ids = { field: useId(), hint: useId() };
	const load = useCallback(() => api.call("mail.get_mailbox_settings", mailboxInput(mailbox.id)), [mailbox.id]);
	const { data: settings, setData, error, setError, reload } = useLoad<MailboxSettingsData>(load);
	const [busy, setBusy] = useState(false);
	const canChange = canChangeSettings(mailbox, rights);

	if (mailbox.kind === "agent") {
		return (
			<Panel title="Screener">
				<p className="field-hint">The Screener is not for the mailbox of an agent. All its mail goes to its inbox.</p>
			</Panel>
		);
	}

	async function change(mode: ScreenerMode) {
		if (!settings || mode === settings.screener.mode) return;
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("mail.update_mailbox_settings", { ...mailboxInput(mailbox.id), screener: mode });
			setData(next);
			onSaved(next);
			onChanged();
			toast({
				message: next.screener.enabled
					? "The Screener is on in this mailbox."
					: "The Screener is off in this mailbox. New mail goes to the inbox.",
			});
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Panel title="Screener">
			<p id={ids.hint} className="field-hint">
				When the Screener is on, the first mail from a new sender outside the organization waits in the Screener. You
				screen the sender in or out, and the sender is not told. Senders that you wrote to, and senders with mail in
				this mailbox, come to the inbox. When you turn the Screener off, the mail that waits moves to the inbox.
				{mailbox.kind === "team" && " This setting is for each person who uses this shared mailbox."}
			</p>
			{!settings && !error && <p className="field-hint">Loading…</p>}
			{!settings && error && <LoadError error={error} onRetry={() => void reload()} />}
			{settings && (
				<>
					<label htmlFor={ids.field} className="visually-hidden">
						Screener
					</label>
					<Select
						id={ids.field}
						className="input default-from-select"
						value={settings.screener.mode}
						options={screenerModeOptions(settings.screener.org_default)}
						onChange={(value) => void change(value as ScreenerMode)}
						disabled={busy || !canChange}
						aria-describedby={ids.hint}
					/>
					{!canChange && <p className="field-hint">{settingsLockedText(mailbox, "the Screener of this mailbox")}</p>}
					<p className="screener-links">
						<Link to={screenerPath(mailbox.id, "waiting")}>Open the Screener</Link>
						<Link to={screenerPath(mailbox.id, "history")}>Open the Screener history</Link>
					</p>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
				</>
			)}
		</Panel>
	);
}

/**
 * Auto delete of the mailbox (`auto_delete` of `mail.update_mailbox_settings`): the days that mail stays in Trash
 * and Spam. A person changes it only when the organization lets the mailboxes choose. Without this, the section
 * tells the setting that applies. It has a Save button, because a change can erase mail.
 */
function AutoDeleteSection({
	mailbox,
	rights,
	onSaved,
}: {
	mailbox: SettingsMailbox;
	rights: MailboxRights;
	onSaved: (settings: MailboxSettingsData) => void;
}) {
	const toast = useToast();
	const ids = { field: useId(), days: useId(), hint: useId() };
	const load = useCallback(() => api.call("mail.get_mailbox_settings", mailboxInput(mailbox.id)), [mailbox.id]);
	const { data: settings, setData, error, setError, reload } = useLoad<MailboxSettingsData>(load);
	/** The fields that the person changed. Null while they show the saved setting. */
	const [changed, setChanged] = useState<MailboxDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const saved = settings?.auto_delete;
	const draft = saved && (changed ?? mailboxDraftOf(saved));

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!draft) return;
		const check = mailboxChange(draft);
		if (!check.ok) return setError(check.error);
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("mail.update_mailbox_settings", {
				...mailboxInput(mailbox.id),
				auto_delete: check.change,
			});
			setData(next);
			setChanged(null);
			onSaved(next);
			toast({ message: autoDeleteState(next.auto_delete.effective_days) });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	/** Why the person cannot change the setting, or null when the person can. */
	function lockedText(canOverride: boolean): string | null {
		if (mailbox.kind === "agent") return "An owner or an admin sets this for all agents in Admin › Mail.";
		if (!canOverride) return "Your organization sets this for each mailbox.";
		return canChangeSettings(mailbox, rights) ? null : settingsLockedText(mailbox, "auto delete in this mailbox");
	}

	const locked = saved ? lockedText(saved.can_override) : null;
	return (
		<Panel title="Auto delete">
			<p id={ids.hint} className="field-hint">
				Auto delete erases mail that stayed in Trash or Spam for a number of days. Nobody can restore that mail. Other
				mail always stays.
				{mailbox.kind === "team" && " This setting is for each person who uses this shared mailbox."}
			</p>
			{!settings && !error && <p className="field-hint">Loading…</p>}
			{!settings && error && <LoadError error={error} onRetry={() => void reload()} />}
			{saved && locked && (
				<>
					<p>{autoDeleteState(saved.effective_days)}</p>
					<p className="field-hint">{locked}</p>
				</>
			)}
			{saved && draft && !locked && (
				<form className="signature-form" onSubmit={save} noValidate>
					<label htmlFor={ids.field} className="visually-hidden">
						Auto delete
					</label>
					<Select
						id={ids.field}
						className="input default-from-select"
						value={draft.mode}
						options={autoDeleteOptions(saved)}
						onChange={(mode) => setChanged({ ...draft, mode })}
						disabled={busy}
						aria-describedby={ids.hint}
					/>
					{draft.mode === "on" && (
						<>
							<label htmlFor={ids.days} className="field-label">
								Days that mail stays in Trash or Spam
							</label>
							<input
								id={ids.days}
								className="input input-days"
								type="number"
								inputMode="numeric"
								min={1}
								max={MAIL_LIMITS.autoDeleteMaxDays}
								step="1"
								value={draft.days}
								onChange={(event) => setChanged({ ...draft, days: event.target.value })}
								disabled={busy}
							/>
						</>
					)}
					{/* The status is always there, so a screen reader reads a text that comes later. */}
					<p className="field-hint" role="status">
						{mailboxWarning(draft, saved)}
					</p>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<button
						type="submit"
						className="button button-primary button-small"
						disabled={busy || !mailboxChanged(draft, saved)}
					>
						{busy ? "Saving…" : "Save auto delete"}
					</button>
				</form>
			)}
		</Panel>
	);
}

/**
 * Who can use the mailbox. Owners and admins change the general access and the members of a shared mailbox here, as in Admin ›
 * Shared mailboxes. A member sees the list. A person changes the delegates of the own mailbox here: nobody
 * else can use it until the person adds one. A delegate sees what the owner lets them do. The mailbox of an
 * agent has no members.
 */
function AccessSection({
	mailbox,
	rights,
	onMembersChanged,
}: {
	mailbox: SettingsMailbox;
	rights: MailboxRights;
	onMembersChanged: () => void;
}) {
	const { whoami } = useSession();
	const admin = isOrgAdmin(whoami.principal);
	if (mailbox.kind === "team" && mailbox.id !== null) {
		return (
			<TeamAccess mailboxId={mailbox.id} admin={admin} selfId={whoami.principal.id} onChanged={onMembersChanged} />
		);
	}
	if (mailbox.kind === "personal") return <DelegateAccess selfId={whoami.principal.id} admin={admin} />;
	if (mailbox.kind === "delegated") {
		const can = memberScopes([
			"mail.read",
			...(rights.modify ? ["mail.modify"] : []),
			...(rights.send ? ["mail.send"] : []),
		]);
		return (
			<>
				<Panel title="Access">
					<p className="field-hint">
						This is the mailbox of {mailbox.display_name}, who lets you use it. You can {scopesText(can)} in it.
						{rights.send &&
							` Mail that you send from it comes from the name and the address of ${mailbox.display_name}.`}{" "}
						Only {mailbox.display_name} changes the settings of this mailbox and who can use it.
					</p>
				</Panel>
				{rights.send && mailbox.id !== null && (
					<OwnRule
						mailboxId={mailbox.id}
						approvers={approversText({ kind: "delegated", owner: mailbox.display_name })}
					/>
				)}
			</>
		);
	}
	return (
		<>
			<Panel title="Access">
				<p className="field-hint">
					The agent uses this mailbox. Owners and admins can read it, and they cannot change it or send from it.
				</p>
			</Panel>
			{mailbox.id !== null && <AgentMailboxApprovals agentId={mailbox.id} />}
		</>
	);
}

/** The words of the delegate editor of the own mailbox of a person. */
const DELEGATE_TEXT: AccessEditorText = {
	caption: () => "The people and agents that can use your mailbox",
	empty: "Only you can use this mailbox. To let a person or an agent use it, add them here.",
	addLabel: "Give access to",
	addHint:
		"The person or the agent then sees your mailbox in Mail. An agent sends from your address only to the recipients that its own policy allows. The people who manage the API tokens of an agent can use what you give to the agent.",
	full: `A mailbox can have at most ${MAILBOX_DELEGATE_LIMITS.delegates} delegates.`,
	newLegend: "The person or the agent can",
	scopesHint:
		"Read shows your mail and your labels. Change sets labels, the read state, archive and trash, and screens senders in or out. Send sends from your name and your address. Only you change the settings of your mailbox and this list.",
	addButton: "Give access",
	removeLabel: (member) => `Remove the access of ${member} to your mailbox`,
	removeTitle: "Remove access?",
	removeConfirm: "Remove access",
	removeBody: (member) =>
		`Remove the access of ${member} to your mailbox? The access ends at once. The mail stays in your mailbox.`,
	removed: (member) => `${member} can no longer use your mailbox.`,
};

/**
 * The delegates of the own mailbox of the person (`mail.list_delegates`, `mail.set_delegate` and
 * `mail.remove_delegate`): the people and agents that the person lets use the mailbox, with what each one can
 * do in it. The list is empty until the person adds a delegate.
 */
function DelegateAccess({ selfId, admin }: { selfId: string; admin: boolean }) {
	const principals = usePrincipals();
	const load = useCallback(async () => (await api.call("mail.list_delegates")).delegates, []);
	const { data: delegates, setData, error, reload } = useLoad<MailboxDelegate[]>(load);
	if (!delegates || !principals) {
		return (
			<Panel title="Access">
				{error ? (
					<LoadError error={error} onRetry={() => void reload()} />
				) : (
					<p className="field-hint">Loading the access…</p>
				)}
			</Panel>
		);
	}
	const setRule = async (sender: SenderRow, rule: SenderRule) => {
		const { delegates: next } = await api.call("mail.set_delegate", {
			principal_id: sender.id,
			scopes: sender.scopes,
			...rule,
		});
		setData(next);
	};
	return (
		<>
			<MailboxAccessEditor
				heading="Access"
				mailboxName="your mailbox"
				members={delegates}
				principals={principals}
				exclude={[selfId]}
				limit={MAILBOX_DELEGATE_LIMITS.delegates}
				// The person adds each right that the delegate needs. Send lets the delegate write as the person.
				newScopes={["mail.read"]}
				text={DELEGATE_TEXT}
				note={
					<>
						To share an address with a team, use a shared mailbox: each member reads it and sends from its address.{" "}
						{admin ? (
							<Link to={adminPath("shared-mailboxes")}>Open Admin › Shared mailboxes</Link>
						) : (
							"An owner or an admin creates one."
						)}
					</>
				}
				onSet={async (principalId, scopes) => {
					setData((await api.call("mail.set_delegate", { principal_id: principalId, scopes })).delegates);
				}}
				onRemove={async (principalId) => {
					setData((await api.call("mail.remove_delegate", { principal_id: principalId })).delegates);
				}}
			/>
			<SenderApprovals
				kind="personal"
				mailboxName="your mailbox"
				senders={senderRows(delegates, principals)}
				canChange
				onSet={setRule}
			/>
		</>
	);
}

function TeamAccess({
	mailboxId,
	admin,
	selfId,
	onChanged,
}: {
	mailboxId: string;
	admin: boolean;
	selfId: string;
	onChanged: () => void;
}) {
	const principals = usePrincipals();
	const load = useCallback(async () => {
		const { team_mailboxes } = await api.call("directory.list_team_mailboxes");
		const found = team_mailboxes.find((item) => item.id === mailboxId);
		if (!found) throw new Error("This shared mailbox no longer exists.");
		return found;
	}, [mailboxId]);
	const { data: team, setData, error, reload } = useLoad<TeamMailbox>(load);

	// The admin can change the own membership. The rights of the open mailbox come from the list of the
	// mailboxes, so the list loads again. An admin who can no longer read the mailbox goes to the own inbox.
	function membersChanged(next: TeamMailbox) {
		setData(next);
		onChanged();
		const own = next.members.find((member) => member.principal_id === selfId);
		const canRead = own?.scopes.includes("mail.read") || next.everyone_scopes.includes("mail.read");
		if (!canRead) navigate(INBOX_PATH, { replace: true });
	}

	const approvals = team && principals && (
		<SenderApprovals
			kind="team"
			mailboxName={team.display_name}
			senders={senderRows(team.members, principals, team.everyone_scopes)}
			canChange={admin}
			selfId={selfId}
			onSet={async (sender, rule) => {
				const result = await api.call("directory.add_team_mailbox_member", {
					mailbox_id: team.id,
					principal_id: sender.id,
					...rule,
				});
				membersChanged(result.team_mailbox);
			}}
		/>
	);
	// An owner or an admin gets the member editor of Admin › Shared mailboxes. It is a section with its own title.
	if (admin && team && principals) {
		return (
			<>
				<SharedMailboxAccess mailbox={team} onChanged={membersChanged} />
				<MembersPart mailbox={team} principals={principals} onChanged={membersChanged} heading="Access" />
				{approvals}
			</>
		);
	}
	return (
		<>
			<Panel title="Access">
				{error ? (
					<LoadError error={error} onRetry={() => void reload()} />
				) : !team || !principals ? (
					<p className="field-hint">Loading the members…</p>
				) : (
					<MemberList team={team} principals={principals} />
				)}
			</Panel>
			{approvals}
		</>
	);
}

/** Who can use a shared mailbox and what each one can do, for a person who cannot change it. */
function MemberList({ team, principals }: { team: TeamMailbox; principals: readonly Principal[] }) {
	const members = team.members
		.flatMap((member) =>
			principals
				.filter((principal) => principal.id === member.principal_id)
				.map((principal) => ({ principal, scopes: memberScopes(member.scopes) })),
		)
		.sort((a, b) => byName(a.principal, b.principal));
	const everyone = memberScopes(team.everyone_scopes);
	return (
		<>
			<p className="field-hint">An owner or an admin adds and removes members, and sets what each one can do.</p>
			<ul className="mailbox-member-list">
				{everyone.length > 0 && (
					<li className="mailbox-member">
						<span className="mailbox-member-name">{EVERYONE}</span>
						<span className="row-note">
							Can {scopesText(everyone)}. {openKindsText(team)}
							{openKindsText(team) && everyone.includes("mail.send") && " They cannot send with it."}
						</span>
					</li>
				)}
				{members.map(({ principal, scopes }) => (
					<li key={principal.id} className="mailbox-member">
						<span className="mailbox-member-name">
							{principal.display_name}
							<span className="row-note">{principal.address}</span>
						</span>
						<span className="row-note">Can {scopesText(scopes)}</span>
					</li>
				))}
			</ul>
		</>
	);
}

/**
 * The default From address of a new message in this mailbox (`default_from` of `mail.update_settings`). It is
 * a setting of the person: each member of a shared mailbox has their own. A reply comes from the mailbox of
 * its conversation, so this setting does not change it.
 */
function DefaultSection({
	mailbox,
	rights,
	mailboxes,
	senders,
	onSaved,
}: {
	mailbox: SettingsMailbox;
	rights: MailboxRights;
	mailboxes: readonly Mailbox[] | null;
	senders: readonly FromOption[];
	onSaved: (settings: MailSettings) => void;
}) {
	const { whoami } = useSession();
	const toast = useToast();
	const ids = { field: useId(), hint: useId() };
	const load = useCallback(() => api.call("mail.get_settings"), []);
	const { data: settings, setData, error, setError, reload } = useLoad<MailSettings>(load);
	// The key (`mailboxKey`) of the address that the person chose and did not save yet.
	const [choice, setChoice] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	if (mailbox.kind === "agent") {
		return (
			<Panel title="Default address">
				<p className="field-hint">Nobody sends from the mailbox of an agent, so it has no default address.</p>
			</Panel>
		);
	}
	if (!rights.send) {
		return (
			<Panel title="Default address">
				<p className="field-hint">
					Your access does not let you send from this mailbox, so you cannot write a new message in it.
				</p>
			</Panel>
		);
	}

	// The saved address counts only while the person can send from it, as in the composer. The list of the
	// mailboxes decides that, so the section waits for it.
	const ownId = whoami.principal.id;
	const ready = settings !== null && mailboxes !== null;
	const current = mailboxKey(defaultFromId(mailbox.id, settings?.default_from ?? {}, senders, ownId));
	const selected = choice ?? current;
	// A saved address that the person can no longer send from does not count, but the server still has it. A
	// save then removes it, so it does not come back with the membership.
	const saved = settings?.default_from[mailbox.id ?? ownId];
	const stale = saved !== undefined && mailboxKey(saved === ownId ? null : saved) !== current;
	const unchanged = selected === current && !stale;
	const name = mailbox.id === null ? "your mailbox" : mailbox.display_name;

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const option = senders.find((sender) => !sender.alias && mailboxKey(sender.id) === selected);
		if (!option || unchanged) return;
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("mail.update_settings", {
				default_from: { mailbox_id: mailbox.id ?? ownId, from_mailbox_id: option.id ?? ownId },
			});
			setData(next);
			setChoice(null);
			onSaved(next);
			toast({ message: `A new message in ${name} comes from ${option.address}.` });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Panel title="Default address">
			<p id={ids.hint} className="field-hint">
				A new message in this mailbox comes from this address. You can change it in the composer. A reply comes from the
				address of its conversation.
				{mailbox.kind === "team" && " Each member of this shared mailbox chooses their own address."}
			</p>
			{!ready && !(error && !settings) && <p className="field-hint">Loading…</p>}
			{!settings && error && <LoadError error={error} onRetry={() => void reload()} />}
			{ready && (
				<form className="default-from-form" onSubmit={save} noValidate>
					<label htmlFor={ids.field} className="visually-hidden">
						Default address
					</label>
					<Select
						id={ids.field}
						className="input default-from-select"
						value={selected}
						// The default is a mailbox, so the list has the primary address of each mailbox and no alias.
						options={senders
							.filter((sender) => !sender.alias)
							.map((sender) => ({
								value: mailboxKey(sender.id),
								label: sender.display_name,
								description: `<${sender.address}>`,
							}))}
						onChange={setChoice}
						disabled={busy}
						aria-describedby={ids.hint}
					/>
					<button type="submit" className="button button-primary button-small" disabled={busy || unchanged}>
						{busy ? "Saving…" : "Save"}
					</button>
				</form>
			)}
			{settings && error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</Panel>
	);
}

/**
 * The plain-text signature of the mailbox (`mail.update_mailbox_settings`). The composer adds it to each
 * new message, reply and forward. The members of a shared mailbox share it.
 */
function SignatureSection({
	mailbox,
	rights,
	onSaved,
}: {
	mailbox: SettingsMailbox;
	rights: MailboxRights;
	onSaved: (settings: MailboxSettingsData) => void;
}) {
	const toast = useToast();
	const ids = { field: useId(), hint: useId(), count: useId() };
	const load = useCallback(() => api.call("mail.get_mailbox_settings", mailboxInput(mailbox.id)), [mailbox.id]);
	const { data: settings, setData, error, setError, reload } = useLoad<MailboxSettingsData>(load);
	const [text, setText] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const canChange = canChangeSettings(mailbox, rights);
	const value = text ?? settings?.signature ?? "";
	const unchanged = settings !== null && value === settings.signature;
	const tooLong = value.length > MAIL_LIMITS.signatureChars;

	// The browser asks before it closes or reloads a tab with a signature that the server does not have.
	const unsaved = settings !== null && !unchanged;
	useOpenWork("save", unsaved);
	useEffect(() => {
		if (!unsaved) return;
		const warn = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [unsaved]);

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (unchanged || tooLong) return;
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("mail.update_mailbox_settings", { ...mailboxInput(mailbox.id), signature: value });
			setData(next);
			setText(null);
			onSaved(next);
			toast({ message: next.signature ? "Signature saved." : "Signature removed." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	const hint =
		mailbox.kind === "agent"
			? "Only the agent changes its signature. It adds the signature to its mail itself."
			: `Plain text. The composer adds it to each new message, reply and forward. You can change it there.${mailbox.kind === "team" ? " This signature is for each person who sends from this shared mailbox." : ""}${mailbox.kind === "delegated" ? " Only the owner of this mailbox changes this signature." : ""}`;

	return (
		<Panel title="Signature">
			{!settings && !error && <p className="field-hint">Loading…</p>}
			{!settings && error && <LoadError error={error} onRetry={() => void reload()} />}
			{settings && (
				<form className="signature-form" onSubmit={save} noValidate>
					<label htmlFor={ids.field} className="visually-hidden">
						Signature
					</label>
					<textarea
						id={ids.field}
						className="input signature-input"
						rows={4}
						value={value}
						placeholder={canChange ? "Your name, role and phone number" : "No signature"}
						onChange={(event) => setText(event.target.value)}
						readOnly={!canChange}
						aria-describedby={`${ids.hint} ${ids.count}`}
						aria-invalid={tooLong || undefined}
						disabled={busy}
					/>
					<div className="signature-meta">
						<p id={ids.hint} className="field-hint signature-hint">
							{hint}
						</p>
						<p id={ids.count} className={`field-hint signature-count${tooLong ? " form-error" : ""}`}>
							{value.length.toLocaleString("en-US")} / {MAIL_LIMITS.signatureChars.toLocaleString("en-US")}
						</p>
					</div>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					{canChange && (
						<button
							type="submit"
							className="button button-primary button-small"
							disabled={busy || unchanged || tooLong}
						>
							{busy ? "Saving…" : "Save signature"}
						</button>
					)}
				</form>
			)}
		</Panel>
	);
}
