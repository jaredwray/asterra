import { MAIL_APPROVAL_LIMITS, type Principal } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { actorKind, KIND_NAMES } from "../../lib/principalKind.ts";
import { Link } from "../../lib/router.tsx";
import { Select } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";
import { principalOption, usePrincipals } from "../../lib/usePrincipals.ts";
import { approvalsPath } from "../../routes.ts";
import { mailboxInput } from "./mailbox.tsx";
import { Panel } from "./SettingsPanel.tsx";
import {
	addApprovedRecipient,
	copyCandidates,
	copyListFull,
	ownRuleText,
	type SenderRow,
	type SenderRule,
} from "./sendApproval.ts";

// The Approvals section of the settings of a mailbox: whose mail from the mailbox waits for the approval of a
// person, the recipients that each sender can mail with no approval, and the copy list of an agent.

/** The approved recipients of one sender, each with a Remove button for a person who can change the rule. */
function RecipientList({
	addresses,
	sender,
	canChange,
	busy,
	onRemove,
}: {
	addresses: readonly string[];
	/** The name of the sender, for the names of the buttons. */
	sender: string;
	canChange: boolean;
	busy: boolean;
	onRemove: (address: string) => void;
}) {
	if (addresses.length === 0) {
		return (
			<p className="field-hint">
				No approved recipients. Each message waits for an approval. Use “Approve always” on a message that waits to add
				its recipients.
			</p>
		);
	}
	return (
		<ul className="approval-recipients" aria-label={`The recipients that ${sender} can mail without an approval`}>
			{addresses.map((address) => (
				<li key={address} className="approval-recipient">
					<span>{address}</span>
					{canChange && (
						<button
							type="button"
							className="icon-button icon-button-small"
							aria-label={`Remove ${address} from the approved recipients of ${sender}`}
							title="Remove"
							disabled={busy}
							onClick={() => onRemove(address)}
						>
							<Icon name="close" size={14} />
						</button>
					)}
				</li>
			))}
		</ul>
	);
}

/** The link to the place where the mail waits. */
function ApprovalsLink() {
	return <Link to={approvalsPath()}>Open Mail › Approvals</Link>;
}

interface SenderApprovalsProps {
	/** The own mailbox of the person, or a shared mailbox. */
	kind: "personal" | "team";
	mailboxName: string;
	/** Each principal that can send from the mailbox (`senderRows`). */
	senders: readonly SenderRow[];
	/** True for the owner of the mailbox, and for an owner or an admin in a shared mailbox. */
	canChange: boolean;
	/** The person who reads the section, to mark the own row. */
	selfId?: string;
	/** Changes the rule of one sender. It throws when the call fails. */
	onSet: (sender: SenderRow, rule: SenderRule) => Promise<void>;
}

/** The Approvals section of the settings of a mailbox: `SenderApprovalList` in a panel. */
export function SenderApprovals(props: SenderApprovalsProps) {
	return (
		<Panel title="Approvals">
			<SenderApprovalList {...props} />
		</Panel>
	);
}

/**
 * The approval rule of each sender of the own mailbox of a person (`mail.set_delegate`) or of a shared mailbox
 * (`directory.add_team_mailbox_member`). A check box sets the rule of one sender. The mail of that sender then
 * waits in Mail › Approvals. The approved recipients of the sender show below, each with a Remove button.
 * The settings of a mailbox and the card of a shared mailbox in Admin show it.
 */
export function SenderApprovalList({ kind, mailboxName, senders, canChange, selfId, onSet }: SenderApprovalsProps) {
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function set(sender: SenderRow, rule: SenderRule, message: string) {
		setBusy(true);
		setError(null);
		try {
			await onSet(sender, rule);
			toast({ message });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	const intro =
		kind === "personal" ? (
			<>
				When a person or an agent needs approval, the mail that they send from your address waits for your decision.
				Nothing goes out before you approve it. <ApprovalsLink />
			</>
		) : (
			<>
				When a member needs approval, the mail that the member sends from {mailboxName} waits for a decision. The
				members who send without an approval, the owners and the admins decide. <ApprovalsLink />
			</>
		);
	const empty =
		kind === "personal"
			? "Nobody else can send from your mailbox. Give a person or an agent Send in Access, then set the approval here."
			: "No member can send from this mailbox.";

	return (
		<>
			<p className="field-hint">{intro}</p>
			{!canChange && kind === "team" && <p className="field-hint">An owner or an admin sets who needs an approval.</p>}
			{senders.length === 0 ? (
				<p className="field-hint">{empty}</p>
			) : (
				<ul className="approval-senders">
					{senders.map((sender) => (
						<li key={sender.id} className="approval-sender">
							<div className="approval-sender-head">
								<span className="mailbox-member-name">
									<span>
										{sender.name}
										{sender.id === selfId && " (you)"}{" "}
										{sender.kind && (
											<span className={`kind kind-${actorKind(sender.kind)}`}>{KIND_NAMES[sender.kind]}</span>
										)}
									</span>
									<span className="row-note">{sender.note}</span>
								</span>
								<label className="check-row check-row-inline">
									<input
										type="checkbox"
										className="checkbox"
										checked={sender.requiresApproval}
										disabled={busy || !canChange}
										onChange={() =>
											void set(
												sender,
												{ requires_approval: !sender.requiresApproval },
												sender.requiresApproval
													? `${sender.name} now sends from ${mailboxName} without an approval.`
													: `The mail of ${sender.name} from ${mailboxName} now waits for an approval.`,
											)
										}
									/>
									<span>Needs approval to send</span>
								</label>
							</div>
							{sender.requiresApproval && (
								<RecipientList
									addresses={sender.approvedRecipients}
									sender={sender.name}
									canChange={canChange}
									busy={busy}
									onRemove={(address) =>
										void set(
											sender,
											{ approved_recipients: sender.approvedRecipients.filter((one) => one !== address) },
											`Mail of ${sender.name} to ${address} now waits for an approval.`,
										)
									}
								/>
							)}
						</li>
					))}
				</ul>
			)}
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</>
	);
}

/**
 * The rule of the person in a mailbox that a different person owns (`send_approval` of
 * `mail.get_mailbox_settings`): a text that tells if the mail of the person waits, and for whom.
 */
export function OwnRule({ mailboxId, approvers }: { mailboxId: string; approvers: string }) {
	const [text, setText] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const load = useCallback(async () => {
		setError(null);
		try {
			const settings = await api.call("mail.get_mailbox_settings", mailboxInput(mailboxId));
			setText(ownRuleText(settings.send_approval, approvers));
		} catch (caught) {
			setError(errorMessage(caught));
		}
	}, [mailboxId, approvers]);
	useEffect(() => {
		void load();
	}, [load]);
	return (
		<Panel title="Approvals">
			{error ? (
				<div role="alert">
					<p className="form-error">{error}</p>
					<button type="button" className="button button-small" onClick={() => void load()}>
						Try again
					</button>
				</div>
			) : (
				<p className="field-hint">{text ?? "Loading…"}</p>
			)}
		</Panel>
	);
}

/**
 * The Approvals section of the own mailbox of an agent or a service account, for an owner or an admin who
 * reads that mailbox. It loads the account from the directory.
 */
export function AgentMailboxApprovals({ agentId }: { agentId: string }) {
	const principals = usePrincipals();
	const [saved, setSaved] = useState<Principal | null>(null);
	const agent = saved ?? principals?.find((principal) => principal.id === agentId) ?? null;
	return (
		<Panel title="Approvals">
			{!principals ? (
				<p className="field-hint">Loading…</p>
			) : !agent ? (
				<p className="field-hint">The directory did not give this account.</p>
			) : (
				<AgentApprovals agent={agent} principals={principals} onSaved={setSaved} />
			)}
		</Panel>
	);
}

/**
 * The approval rule of the own mailbox of an agent or a service account (`directory.update_agent_mail_approval`):
 * the check box of the rule, the recipients that the agent can mail with no approval, and the people who get a
 * copy of the mail that goes out with no approval. Each change saves at once. The sponsor of the agent, an
 * owner or an admin changes it, and for a service account an owner or an admin.
 */
export function AgentApprovals({
	agent,
	principals,
	onSaved,
}: {
	agent: Principal;
	principals: readonly Principal[];
	/** Called with the account after a save. */
	onSaved: (agent: Principal) => void;
}) {
	const toast = useToast();
	const ids = { address: useId(), addressHint: useId(), copy: useId(), copyHint: useId() };
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [address, setAddress] = useState("");
	const [candidate, setCandidate] = useState("");
	const rule = agent.mail_approval ?? { requires_approval: true, approved_recipients: [], auto_cc: [] };
	const name = agent.display_name;
	const deciders = agent.kind === "service" ? "An owner or an admin" : "Its sponsor, an owner or an admin";
	const copies = rule.auto_cc.map((id) => {
		const person = principals.find((principal) => principal.id === id);
		return {
			id,
			name: person?.display_name ?? "Unknown account",
			note: person?.address ?? id,
			archived: person?.archived_at != null,
		};
	});
	const candidates = copyCandidates(principals, rule.auto_cc);
	const full = copyListFull(rule.auto_cc);

	async function save(
		change: { requires_approval?: boolean; approved_recipients?: string[]; auto_cc?: string[] },
		message: string,
	): Promise<boolean> {
		setBusy(true);
		setError(null);
		try {
			const { principal } = await api.call("directory.update_agent_mail_approval", {
				principal_id: agent.id,
				...change,
			});
			onSaved(principal);
			toast({ message });
			return true;
		} catch (caught) {
			setError(errorMessage(caught));
			return false;
		} finally {
			setBusy(false);
		}
	}

	async function addAddress(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const next = addApprovedRecipient(rule.approved_recipients, address);
		if (next.error !== null) return setError(next.error);
		if (
			await save(
				{ approved_recipients: next.list },
				`${name} can now send mail to ${next.list.at(-1)} without an approval.`,
			)
		) {
			setAddress("");
		}
	}

	async function addCopy(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const person = candidates.find((one) => one.id === candidate);
		if (!person) return setError("Select a person.");
		if (
			await save(
				{ auto_cc: [...rule.auto_cc, person.id] },
				`${person.display_name} now gets a copy of the mail that ${name} sends without an approval.`,
			)
		) {
			setCandidate("");
		}
	}

	return (
		<div className="approval-agent">
			<label className="check-row">
				<input
					type="checkbox"
					className="checkbox"
					checked={rule.requires_approval}
					disabled={busy}
					onChange={() =>
						void save(
							{ requires_approval: !rule.requires_approval },
							rule.requires_approval
								? `${name} now sends from its mailbox without an approval.`
								: `The mail of ${name} from its mailbox now waits for an approval.`,
						)
					}
				/>
				<span>
					A person must approve the mail of {name}
					<span className="check-hint">
						Each message that {name} sends from its own mailbox waits in Mail › Approvals, also mail to a person of this
						organization. {deciders} decides. Mail to the approved recipients below goes out at once. The outbound
						policy of {name} still applies to each message.
					</span>
				</span>
			</label>

			{rule.requires_approval && (
				<div className="approval-agent-part">
					<h3 className="message-section-title">Approved recipients</h3>
					<RecipientList
						addresses={rule.approved_recipients}
						sender={name}
						canChange
						busy={busy}
						onRemove={(removed) =>
							void save(
								{ approved_recipients: rule.approved_recipients.filter((one) => one !== removed) },
								`Mail of ${name} to ${removed} now waits for an approval.`,
							)
						}
					/>
					<form className="default-from-form" onSubmit={(event) => void addAddress(event)} noValidate>
						<label htmlFor={ids.address} className="visually-hidden">
							An address that {name} can mail without an approval
						</label>
						<input
							id={ids.address}
							className="input"
							type="email"
							autoComplete="off"
							placeholder="name@example.com"
							value={address}
							onChange={(event) => setAddress(event.target.value)}
							aria-describedby={ids.addressHint}
							disabled={busy}
						/>
						<button type="submit" className="button button-small" disabled={busy || address.trim() === ""}>
							Add address
						</button>
					</form>
					<p id={ids.addressHint} className="field-hint">
						A message goes out without an approval only when each of its recipients is in this list. At most{" "}
						{MAIL_APPROVAL_LIMITS.approvedRecipients} addresses.
					</p>
				</div>
			)}

			<div className="approval-agent-part">
				<h3 className="message-section-title">People who get a copy</h3>
				{copies.length === 0 ? (
					<p className="field-hint">Nobody gets a copy.</p>
				) : (
					<ul className="approval-recipients" aria-label={`The people who get a copy of the mail of ${name}`}>
						{copies.map((person) => (
							<li key={person.id} className="approval-recipient">
								<span>
									{person.name} <span className="row-note">{person.note}</span>
									{person.archived && <span className="chip chip-small">Archived</span>}
								</span>
								<button
									type="button"
									className="icon-button icon-button-small"
									aria-label={`Remove ${person.name} from the people who get a copy`}
									title="Remove"
									disabled={busy}
									onClick={() =>
										void save(
											{ auto_cc: rule.auto_cc.filter((one) => one !== person.id) },
											`${person.name} gets no more copies of the mail of ${name}.`,
										)
									}
								>
									<Icon name="close" size={14} />
								</button>
							</li>
						))}
					</ul>
				)}
				<form className="default-from-form" onSubmit={(event) => void addCopy(event)} noValidate>
					<label htmlFor={ids.copy} className="visually-hidden">
						A person who gets a copy of the mail of {name}
					</label>
					<Select
						id={ids.copy}
						value={candidate}
						options={candidates.map(principalOption)}
						placeholder="Select a person"
						onChange={setCandidate}
						aria-describedby={ids.copyHint}
						disabled={busy || full || candidates.length === 0}
					/>
					<button type="submit" className="button button-small" disabled={busy || full || candidate === ""}>
						Add person
					</button>
				</form>
				<p id={ids.copyHint} className="field-hint">
					{full
						? `The list can have at most ${MAIL_APPROVAL_LIMITS.autoCc} people.`
						: `When ${name} sends mail from its own mailbox without an approval, Asterra adds these people to Cc. Each recipient sees them. A message that a person approved gets no copy.`}
				</p>
			</div>
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}
