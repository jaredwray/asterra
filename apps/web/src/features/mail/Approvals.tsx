import type { DraftLogEntry, Mailbox, PendingDraft, PendingDraftDetail } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { base64ToBytes, saveBytes } from "../../lib/base64.ts";
import { formatBytes, fullDate, shortDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { Link, navigate } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { type ApprovalsTab, approvalsPath, viewPath } from "../../routes.ts";
import { isOrgAdmin, useSession } from "../auth/session.tsx";
import {
	alwaysChoices,
	approvedText,
	CANCELED_TEXT,
	type DraftForm,
	decidedText,
	decisionLabel,
	draftIsGone,
	draftSubject,
	editsOf,
	expiresText,
	formOf,
	holdText,
	htmlPartNotice,
	logText,
	recipientsLine,
	rejectedText,
} from "./approvals.ts";
import { DraftActions } from "./DraftActions.tsx";
import { MessageBody } from "./MessageBody.tsx";

export interface ApprovalsProps {
	tab: ApprovalsTab;
	/** The draft that the person reviews, or null for the list. */
	draftId: string | null;
	/** The drafts that the person can decide now. Null while they load. */
	drafts: readonly PendingDraft[] | null;
	/** The drafts that the person wrote and that wait for a different person. Null while they load. */
	own: readonly PendingDraft[] | null;
	mailboxes: readonly Mailbox[] | null;
	/** Called after a decision, so the count and the lists load again. */
	onDecided: () => void;
}

/** The mailbox that a draft goes out from, in words. Null for the own mailbox of the sender. */
function mailboxText(draft: PendingDraft, mailboxes: readonly Mailbox[] | null): string | null {
	if (draft.mailbox_id === draft.agent.principal_id) return null;
	const mailbox = mailboxes?.find((listed) => listed.id === draft.mailbox_id);
	if (mailbox) return `from ${mailbox.display_name} <${mailbox.address}>`;
	return draft.mailbox_id.startsWith("tmb_") ? "from a team mailbox" : "from the mailbox of a person";
}

/** The chip with the kind of the sender of a draft: an agent, or a person whose mail needs an approval. */
function SenderKind({ draft }: { draft: PendingDraft }) {
	return draft.agent.kind === "agent" ? (
		<span className="kind kind-agent">agent</span>
	) : (
		<span className="kind kind-human">person</span>
	);
}

/**
 * The approvals view of Mail (`/mail/approvals`). Mail waits here for a person when the approval rule of a
 * mailbox applies to its sender, or when the outbound policy of an agent refused a recipient. The person
 * approves it, changes it and sends it, or rejects it. A person whose own mail waits sees it here, and can
 * cancel it. The Log tab shows the draft log of the organization to an owner or an admin.
 */
export function Approvals(props: ApprovalsProps) {
	const { whoami } = useSession();
	const admin = isOrgAdmin(whoami.principal);
	const { tab, draftId } = props;
	return (
		<main id="main" className="mail-main" tabIndex={-1}>
			<div className="toolbar">
				<Link
					to={draftId ? approvalsPath() : viewPath({ kind: "system", view: "inbox" })}
					className="icon-button"
					aria-label={draftId ? "Back to the approvals" : "Back to the inbox"}
					title={draftId ? "Back to the approvals" : "Back to the inbox"}
				>
					<Icon name="back" />
				</Link>
				<div className="page-title">
					<Icon name="check" />
					<h1 className="toolbar-title">Approvals</h1>
				</div>
			</div>
			<div className="mail-scroll">
				<div className="page screener">
					{draftId ? (
						<DraftReview key={draftId} draftId={draftId} mailboxes={props.mailboxes} onDecided={props.onDecided} />
					) : (
						<>
							<p className="panel-intro">
								Mail waits here when its sender needs an approval in the mailbox, or when the outbound policy of an
								agent does not allow a recipient. Approve the mail to send it, or reject it. The sender gets your
								decision. The settings of a mailbox show who needs an approval there.
							</p>
							{admin && (
								<nav className="screener-tabs" aria-label="Approval views">
									<Link
										to={approvalsPath()}
										className={tab === "waiting" ? "segment segment-active" : "segment"}
										aria-current={tab === "waiting" ? "page" : undefined}
									>
										Waiting
									</Link>
									<Link
										to={approvalsPath({ tab: "log" })}
										className={tab === "log" ? "segment segment-active" : "segment"}
										aria-current={tab === "log" ? "page" : undefined}
									>
										Log
									</Link>
								</nav>
							)}
							{tab === "log" && admin ? (
								<DraftLog />
							) : (
								<>
									<WaitingList {...props} />
									<OwnList {...props} />
								</>
							)}
						</>
					)}
				</div>
			</div>
		</main>
	);
}

/** The drafts that wait for the person, the newest first. */
function WaitingList({ drafts, mailboxes, onDecided }: ApprovalsProps) {
	return (
		<section className="panel" aria-label="Mail that waits for your approval">
			{drafts === null && <p className="panel-card panel-empty">Loading…</p>}
			{drafts?.length === 0 && <p className="panel-card panel-empty">No mail waits for your approval.</p>}
			{drafts && drafts.length > 0 && (
				<ul className="panel-card screener-list approval-list">
					{drafts.map((draft) => {
						const mailbox = mailboxText(draft, mailboxes);
						return (
							<li key={draft.id} className="screener-row">
								<DraftSummary draft={draft} mailbox={mailbox} />
								<DraftActions draft={draft} onGone={onDecided} />
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}

/** The lines of one draft in a list: its sender, its subject, its recipients and why it waits. */
function DraftSummary({ draft, mailbox }: { draft: PendingDraft; mailbox: string | null }) {
	return (
		<>
			<div className="screener-sender">
				<span className="screener-name">{draft.agent.display_name}</span>
				<SenderKind draft={draft} />
				{mailbox && <span className="row-note">{mailbox}</span>}
			</div>
			<p className="screener-preview screener-line">
				<span className="screener-subject">{draftSubject(draft)}</span>
				{draft.snippet && <span className="row-note"> – {draft.snippet}</span>}
			</p>
			<p className="row-note screener-line">{recipientsLine(draft)}</p>
			<p className="row-note screener-line">
				{holdText(draft)} Written {shortDate(draft.created_at)}. {expiresText(draft.expires_at)}.
			</p>
		</>
	);
}

/**
 * The mail of the person that waits for the approval of a different person, the newest first. The person can
 * cancel it (`mail.cancel_pending_draft`). The section does not show when the person has no such mail.
 */
function OwnList({ own, mailboxes, onDecided }: ApprovalsProps) {
	const toast = useToast();
	const [busy, setBusy] = useState<string | null>(null);
	if (!own || own.length === 0) return null;

	async function cancel(draft: PendingDraft) {
		setBusy(draft.id);
		try {
			await api.call("mail.cancel_pending_draft", { draft_id: draft.id });
			toast({ message: CANCELED_TEXT });
			onDecided();
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
			if (draftIsGone(caught)) onDecided();
		} finally {
			setBusy(null);
		}
	}

	return (
		<section className="panel" aria-labelledby="approvals-own-title">
			<h2 id="approvals-own-title" className="panel-title">
				Your mail that waits
			</h2>
			<ul className="panel-card screener-list approval-list">
				{own.map((draft) => (
					<li key={draft.id} className="screener-row">
						<DraftSummary draft={draft} mailbox={mailboxText(draft, mailboxes)} />
						<div className="member-request-actions">
							<button
								type="button"
								className="button button-small"
								aria-label={decisionLabel("Cancel", draft)}
								disabled={busy !== null}
								onClick={() => void cancel(draft)}
							>
								{busy === draft.id ? "Canceling…" : "Cancel"}
							</button>
							<Link to={approvalsPath({ draftId: draft.id })} className="button button-small">
								Open
							</Link>
						</div>
					</li>
				))}
			</ul>
		</section>
	);
}

type Loaded =
	| { status: "loading" }
	| { status: "error"; error: string }
	| { status: "ready"; draft: PendingDraftDetail };

/** One draft with its complete mail, and the decisions of the person. */
function DraftReview({
	draftId,
	mailboxes,
	onDecided,
}: {
	draftId: string;
	mailboxes: readonly Mailbox[] | null;
	onDecided: () => void;
}) {
	const toast = useToast();
	const { whoami } = useSession();
	const ids = { to: useId(), cc: useId(), bcc: useId(), subject: useId(), text: useId(), reason: useId() };
	const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
	const [form, setForm] = useState<DraftForm | null>(null);
	/** The recipients that Approve always remembers, while the person chooses them. Null when the choice is closed. */
	const [always, setAlways] = useState<string[] | null>(null);
	const [reason, setReason] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		setLoaded({ status: "loading" });
		try {
			setLoaded({ status: "ready", draft: await api.call("mail.get_pending_draft", { draft_id: draftId }) });
		} catch (caught) {
			setLoaded({ status: "error", error: errorMessage(caught) });
		}
	}, [draftId]);

	useEffect(() => {
		void load();
	}, [load]);

	if (loaded.status === "loading") return <p className="panel-card panel-empty">Loading…</p>;
	if (loaded.status === "error") {
		return (
			<div role="alert">
				<p className="form-error">{loaded.error}</p>
				<button type="button" className="button button-small" onClick={() => void load()}>
					Try again
				</button>
			</div>
		);
	}
	const { draft } = loaded;
	const text = draft.body?.text ?? "";
	const mailbox = mailboxText(draft, mailboxes);
	const htmlNotice = draft.body ? htmlPartNotice(draft.body) : null;

	/** Runs one decision. After it, the list shows: the draft does not wait. */
	async function run(name: string, decide: () => Promise<string>) {
		setBusy(name);
		setError(null);
		try {
			toast({ message: await decide() });
			onDecided();
			navigate(approvalsPath());
		} catch (caught) {
			setError(errorMessage(caught));
			// A different decision came first. The view shows that decision.
			if (draftIsGone(caught)) {
				onDecided();
				void load();
			}
		} finally {
			setBusy(null);
		}
	}

	const approve = (action: "approve" | "approve_and_allow") =>
		run(action, async () => {
			const result = await api.call("mail.approve_draft", { draft_id: draft.id, action });
			return approvedText(draft, result.allowlist_added, result.approved_recipients_added);
		});

	const recipients = alwaysChoices(draft);
	/** Sends the mail, and remembers the chosen recipients for the next mail of the sender. */
	const approveAlways = (chosen: readonly string[]) =>
		run("approve_always", async () => {
			const result = await api.call("mail.approve_draft", {
				draft_id: draft.id,
				action: "approve_always",
				// Without the field, the server remembers each recipient.
				...(chosen.length < recipients.length ? { always_recipients: [...chosen] } : {}),
			});
			return approvedText(draft, result.allowlist_added, result.approved_recipients_added);
		});

	/** The sender takes the own mail back. */
	const cancel = () =>
		run("cancel", async () => {
			await api.call("mail.cancel_pending_draft", { draft_id: draft.id });
			return CANCELED_TEXT;
		});
	const byMailbox = draft.held_by === "mailbox";
	const ownDraft = draft.agent.principal_id === whoami.principal.id;

	function sendEdited(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!form) return;
		const { edits, error: problem } = editsOf(draft, text, form);
		if (problem) return setError(problem);
		void run("edit", async () => {
			// A form with no change is an approval of the mail as the agent wrote it.
			const result = edits
				? await api.call("mail.approve_draft", { draft_id: draft.id, action: "edit_and_send", edits })
				: await api.call("mail.approve_draft", { draft_id: draft.id });
			return approvedText(draft, result.allowlist_added, result.approved_recipients_added);
		});
	}

	function reject(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		void run("reject", async () => {
			const trimmed = reason.trim();
			await api.call("mail.reject_draft", { draft_id: draft.id, ...(trimmed ? { reason: trimmed } : {}) });
			return rejectedText(draft);
		});
	}

	const field = (key: keyof DraftForm, label: string, id: string) => (
		<div className="field">
			<label htmlFor={id} className="field-label">
				{label}
			</label>
			<input
				id={id}
				className="input"
				autoComplete="off"
				value={form?.[key] ?? ""}
				onChange={(event) => setForm((current) => (current ? { ...current, [key]: event.target.value } : current))}
				disabled={busy !== null}
			/>
		</div>
	);

	return (
		<>
			<section className="panel" aria-label="The mail that waits">
				<div className="panel-card approval-mail">
					<h2 className="panel-title">{draftSubject(draft)}</h2>
					<p className="screener-line">
						<span className="screener-name">{draft.agent.display_name}</span> <SenderKind draft={draft} />{" "}
						<span className="row-note">
							wrote this mail {shortDate(draft.created_at)}
							{mailbox ? `, ${mailbox}` : ""}
						</span>
					</p>
					<p className="row-note screener-line">{recipientsLine(draft)}</p>
					{draft.body?.from_address && (
						<p className="row-note screener-line">The recipients see the alias {draft.body.from_address} in From.</p>
					)}
					{draft.status === "pending" ? (
						<p className="notice notice-warning" role="status">
							<Icon name="info" size={16} className="notice-icon" />
							<span>
								{holdText(draft)} {expiresText(draft.expires_at)}.
							</span>
						</p>
					) : (
						<p className="notice" role="status">
							<Icon name="info" size={16} className="notice-icon" />
							<span>{decidedText(draft)}</span>
						</p>
					)}
					{draft.body && !form && (
						<>
							<MessageBody
								body={{ ...draft.body, remote_images_blocked: 0, truncated: false, omitted: false }}
								subject={draft.subject}
							/>
							{htmlNotice && (
								<p className={htmlNotice.warning ? "notice notice-warning" : "notice"} role="status">
									<Icon name="info" size={16} className="notice-icon" />
									<span>{htmlNotice.text}</span>
								</p>
							)}
							{/* The recipient gets the two parts. A mail program can show the text part. */}
							{(draft.body.html !== null || draft.body.html_unreadable) && (
								<section className="approval-text-part" aria-label="The plain text part of the mail">
									<h3 className="message-section-title">Plain text part</h3>
									<div className="message-text">{draft.body.text}</div>
								</section>
							)}
						</>
					)}
					{draft.status === "pending" && draft.attachments.length > 0 && <DraftAttachments draft={draft} />}
				</div>
			</section>

			{draft.can_decide && form && (
				<form className="panel-card approval-form" onSubmit={sendEdited} noValidate>
					<h2 className="panel-title">Change the mail</h2>
					<p className="field-hint screener-line">
						Put a comma between two addresses. No policy and no approval rule limits the recipients that you add.
						{draft.body?.html
							? " A change of the text removes the formatting of the sender: the mail goes out as plain text."
							: ""}
					</p>
					{field("to", "To", ids.to)}
					{field("cc", "Cc", ids.cc)}
					{field("bcc", "Bcc", ids.bcc)}
					{field("subject", "Subject", ids.subject)}
					<div className="field">
						<label htmlFor={ids.text} className="field-label">
							Text
						</label>
						<textarea
							id={ids.text}
							className="input textarea approval-text"
							rows={12}
							value={form.text}
							onChange={(event) => setForm({ ...form, text: event.target.value })}
							disabled={busy !== null}
						/>
					</div>
					<div className="screener-actions">
						<button type="submit" className="button button-primary button-small" disabled={busy !== null}>
							{busy === "edit" ? "Sending…" : "Send with the changes"}
						</button>
						<button
							type="button"
							className="button button-small"
							disabled={busy !== null}
							onClick={() => setForm(null)}
						>
							Discard the changes
						</button>
					</div>
				</form>
			)}

			{draft.can_decide && !form && (
				<section className="panel-card approval-form" aria-label="Your decision">
					<h2 className="panel-title">Your decision</h2>
					<div className="screener-actions">
						<button
							type="button"
							className="button button-primary button-small"
							disabled={busy !== null}
							onClick={() => void approve("approve")}
						>
							{busy === "approve" ? "Sending…" : "Approve and send"}
						</button>
						{byMailbox ? (
							<button
								type="button"
								className="button button-small"
								disabled={busy !== null}
								aria-expanded={always !== null}
								onClick={() => setAlways(always === null ? recipients : null)}
							>
								Approve always
							</button>
						) : (
							<button
								type="button"
								className="button button-small"
								disabled={busy !== null}
								onClick={() => void approve("approve_and_allow")}
							>
								{busy === "approve_and_allow" ? "Sending…" : "Approve, and always allow these recipients"}
							</button>
						)}
						<button
							type="button"
							className="button button-small"
							disabled={busy !== null}
							onClick={() => setForm(formOf(draft, text))}
						>
							Edit
						</button>
					</div>
					{byMailbox && always !== null && (
						<AlwaysChoice
							draft={draft}
							recipients={recipients}
							chosen={always}
							busy={busy}
							onChange={setAlways}
							onApprove={() => void approveAlways(always)}
						/>
					)}
					{byMailbox && always === null && (
						<p className="field-hint screener-line">
							“Approve always” sends this mail, and lets {draft.agent.display_name} send later mail from this mailbox to
							the recipients that you choose without an approval.
						</p>
					)}
					{!byMailbox && (
						<p className="field-hint screener-line">
							“Always allow” adds {draft.blocked_recipients.join(", ")} to the outbound allowlist of{" "}
							{draft.agent.display_name}. The agent then sends mail to{" "}
							{draft.blocked_recipients.length === 1 ? "it" : "them"} without an approval.
						</p>
					)}
					<form className="approval-reject" onSubmit={reject}>
						<label htmlFor={ids.reason} className="field-label">
							Reason for the sender (optional)
						</label>
						<div className="screener-form-row">
							<input
								id={ids.reason}
								className="input"
								autoComplete="off"
								maxLength={1000}
								value={reason}
								onChange={(event) => setReason(event.target.value)}
								disabled={busy !== null}
							/>
							<button type="submit" className="button button-small" disabled={busy !== null}>
								{busy === "reject" ? "Rejecting…" : "Reject"}
							</button>
						</div>
					</form>
				</section>
			)}
			{!draft.can_decide && ownDraft && draft.status === "pending" && (
				<section className="panel-card approval-form" aria-label="Your mail">
					<h2 className="panel-title">Your mail</h2>
					<p className="field-hint screener-line">
						This mail waits for the approval of a different person. You can cancel it. Nothing goes out then.
					</p>
					<div className="screener-actions">
						<button
							type="button"
							className="button button-small"
							disabled={busy !== null}
							onClick={() => void cancel()}
						>
							{busy === "cancel" ? "Canceling…" : "Cancel this mail"}
						</button>
					</div>
				</section>
			)}
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}

			<section className="panel-card approval-form" aria-label="The history of the mail">
				<h2 className="panel-title">History</h2>
				<ul className="screener-list">
					{draft.history.map((entry) => (
						<li key={entry.id} className="screener-row">
							<LogLine entry={entry} />
						</li>
					))}
				</ul>
			</section>
		</>
	);
}

/**
 * The choice of Approve always: one check box for each recipient that waits for the approval (`alwaysChoices`).
 * Each one is selected at first.
 * The mail goes to each recipient. The selected ones are the recipients that the sender can mail from the
 * mailbox with no approval from now on.
 */
function AlwaysChoice({
	draft,
	recipients,
	chosen,
	busy,
	onChange,
	onApprove,
}: {
	draft: PendingDraft;
	recipients: readonly string[];
	chosen: readonly string[];
	busy: string | null;
	onChange: (chosen: string[]) => void;
	onApprove: () => void;
}) {
	const hintId = useId();
	const blocked = draft.blocked_recipients.filter((address) => chosen.includes(address));
	return (
		<fieldset className="approval-always" aria-describedby={hintId}>
			<legend className="field-label">
				{draft.agent.display_name} can always send mail from this mailbox, without an approval, to
			</legend>
			{recipients.map((address) => (
				<label key={address} className="check-row">
					<input
						type="checkbox"
						className="checkbox"
						checked={chosen.includes(address)}
						onChange={() =>
							onChange(recipients.filter((one) => (one === address ? !chosen.includes(one) : chosen.includes(one))))
						}
						disabled={busy !== null}
					/>
					<span>{address}</span>
				</label>
			))}
			<p id={hintId} className="field-hint">
				This mail goes to each of its recipients. Later mail goes out without an approval only when each of its
				recipients is approved.
				{blocked.length > 0 &&
					` The outbound policy of the agent does not allow ${blocked.join(", ")}. If you can change that policy, the ${blocked.length === 1 ? "address goes" : "addresses go"} to its allowlist. If not, the policy still holds later mail to ${blocked.length === 1 ? "it" : "them"}.`}{" "}
				You can remove a recipient again in the settings of the mailbox.
			</p>
			<div className="screener-actions">
				<button
					type="button"
					className="button button-primary button-small"
					disabled={busy !== null || chosen.length === 0}
					onClick={onApprove}
				>
					{busy === "approve_always" ? "Sending…" : "Approve, and always allow the selected recipients"}
				</button>
			</div>
		</fieldset>
	);
}

/** The attachments of a draft that waits, each with a download. */
function DraftAttachments({ draft }: { draft: PendingDraft }) {
	const toast = useToast();
	const [busy, setBusy] = useState<number | null>(null);

	async function download(index: number) {
		setBusy(index);
		try {
			const file = await api.call("mail.get_pending_draft_attachment", { draft_id: draft.id, index });
			saveBytes(base64ToBytes(file.content_base64), file.filename);
		} catch (caught) {
			toast({ message: `The download failed. ${errorMessage(caught)}`, tone: "error" });
		} finally {
			setBusy(null);
		}
	}

	return (
		<section className="attachments" aria-label="Attachments">
			<h3 className="message-section-title">
				{draft.attachments.length === 1 ? "1 attachment" : `${draft.attachments.length} attachments`}
			</h3>
			<ul className="file-cards">
				{draft.attachments.map((attachment) => (
					<li key={attachment.index} className="file-card">
						<span className="file-card-icon">
							<Icon name={attachment.mime_type.startsWith("image/") ? "image" : "file"} size={20} />
						</span>
						<span className="file-card-text">
							<span className="file-card-name" title={attachment.filename}>
								{attachment.filename || "(no name)"}
							</span>
							<span className="file-card-meta">
								{formatBytes(attachment.size)} · {attachment.mime_type}
							</span>
						</span>
						<button
							type="button"
							className="icon-button icon-button-small file-card-action"
							onClick={() => void download(attachment.index)}
							disabled={busy === attachment.index}
							aria-label={`Download ${attachment.filename || "attachment"}`}
							title="Download"
						>
							{busy === attachment.index ? (
								<span className="spinner spinner-small" aria-hidden="true" />
							) : (
								<Icon name="download" size={18} />
							)}
						</button>
					</li>
				))}
			</ul>
			<p className="field-hint">The sender attached these files. Open a file only if you trust its content.</p>
		</section>
	);
}

/** One entry of the draft log: who did what, when, and the recipients at that time. */
function LogLine({ entry }: { entry: DraftLogEntry }) {
	return (
		<>
			<p className="screener-line">
				<span className="screener-name">{logText(entry)}</span>{" "}
				<span className="row-note" title={fullDate(entry.at)}>
					{shortDate(entry.at)}
				</span>
			</p>
			<p className="row-note screener-line">{recipientsLine(entry.recipients)}</p>
		</>
	);
}

/** The draft log of the organization (`mail.list_draft_log`), the newest entry first. Owners and admins only. */
function DraftLog() {
	const [entries, setEntries] = useState<DraftLogEntry[] | null>(null);
	const [next, setNext] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [more, setMore] = useState(false);

	const load = useCallback(async (cursor: string | null) => {
		setError(null);
		setMore(cursor !== null);
		try {
			const page = await api.call("mail.list_draft_log", cursor ? { cursor } : {});
			setEntries((current) => (cursor && current ? [...current, ...page.entries] : page.entries));
			setNext(page.next_cursor);
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setMore(false);
		}
	}, []);

	useEffect(() => {
		void load(null);
	}, [load]);

	return (
		<section className="panel" aria-label="The draft log">
			<p className="panel-intro">
				Each change of mail that waited for an approval: who acted, when, and the recipients. The log has no subject and
				no text of the mail.
			</p>
			{entries === null && !error && <p className="panel-card panel-empty">Loading…</p>}
			{entries?.length === 0 && <p className="panel-card panel-empty">The log has no entries.</p>}
			{entries && entries.length > 0 && (
				<ul className="panel-card screener-list approval-list">
					{entries.map((entry) => (
						<li key={entry.id} className="screener-row">
							<LogLine entry={entry} />
						</li>
					))}
				</ul>
			)}
			{error && (
				<div role="alert">
					<p className="form-error">{error}</p>
					<button type="button" className="button button-small" onClick={() => void load(null)}>
						Try again
					</button>
				</div>
			)}
			{next && (
				<button type="button" className="button button-small" disabled={more} onClick={() => void load(next)}>
					{more ? "Loading…" : "Load more"}
				</button>
			)}
		</section>
	);
}
