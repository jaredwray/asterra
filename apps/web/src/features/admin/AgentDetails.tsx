import type { OutboundPolicy, Principal } from "@asterra/contracts";
import { type FormEvent, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { Link } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { viewPath } from "../../routes.ts";
import { isOrgAdmin, useSession } from "../auth/session.tsx";
import { AgentApprovals } from "../mail/MailboxApprovals.tsx";
import { ApiKeyManager } from "../settings/ApiKeys.tsx";
import { TargetWebhooks } from "../settings/TargetWebhooks.tsx";
import { AGENT_WEBHOOK_DOMAINS } from "../settings/webhookModel.ts";
import { AccountRequests } from "./AccountRequests.tsx";
import { MemberAccess } from "./MemberAccess.tsx";
import { OAuthGrants } from "./OAuthGrants.tsx";
import {
	draftAfterPolicyChange,
	invalidAllowlistEntries,
	POLICY_MODES,
	parseAllowlist,
	policyDraftDirty,
	policyDraftFrom,
	sameOutboundPolicy,
} from "./policy.ts";
import { AgentSuggestionsPart } from "./SuggestionSettings.tsx";
import { useMemberAccess } from "./useMemberAccess.ts";

interface AgentDetailsProps {
	agent: Principal;
	sponsor: Principal | null;
	/** The whole directory, for the name of the agent of a member request. */
	principals: readonly Principal[];
	/** True for an owner or an admin, who can read the mailbox of each agent. A sponsor cannot. */
	canReadMail: boolean;
	/** True when the page has no sponsor field. A sponsor then sees who is accountable. */
	showSponsor: boolean;
	onChanged: () => void;
}

/**
 * The tools of one agent, for its sponsor, an owner or an admin: its outbound policy, the approval rule of its
 * mailbox, the setting of suggestions, the apps that connected
 * as it with OAuth, its webhooks, its API tokens, the requests to add it to a room, and a read-only summary of
 * what it can reach and do. An API token and a connection only prove who the agent is. An owner
 * or an admin also gets a link to the mailbox, which they can read. Only the sponsor can add a webhook or an
 * event for the agent. A new webhook belongs to the agent. An owner or an admin can clear an event, and can
 * delete a webhook that the agent owns.
 */
export function AgentDetails({ agent, sponsor, principals, canReadMail, showSponsor, onChanged }: AgentDetailsProps) {
	const { whoami } = useSession();
	const policy = agent.outbound_policy ?? { mode: "internal-only", allowlist: [] };
	const { access, error, reload } = useMemberAccess(agent.id);
	return (
		<>
			<div className="admin-card-meta">
				<div>
					{showSponsor && <p>Sponsor: {sponsor ? `${sponsor.display_name} (${sponsor.address})` : "none"}</p>}
					{canReadMail && (
						<p className="field-hint">Read only. The audit log records the conversations that you open.</p>
					)}
				</div>
				{canReadMail && (
					<Link to={viewPath({ kind: "system", view: "inbox" }, agent.id)} className="button button-small">
						<Icon name="mail" size={16} />
						Read the mail of {agent.display_name}
					</Link>
				)}
			</div>
			<PolicyForm agent={agent} policy={policy} onChanged={onChanged} />
			<MailApprovalPart agent={agent} principals={principals} onChanged={onChanged} />
			<AgentSuggestionsPart agent={agent} onChanged={onChanged} />
			<OAuthGrants principalId={agent.id} agentName={agent.display_name} />
			<TargetWebhooks
				heading={`Webhooks of ${agent.display_name}`}
				targetId={agent.id}
				targetName={agent.display_name}
				domains={AGENT_WEBHOOK_DOMAINS}
				canCreate={agent.sponsor_id === whoami.principal.id}
				agent
				principals={principals}
				note={`The list has each webhook that gets an event of ${agent.display_name}, and each webhook that ${agent.display_name} owns. Only the sponsor can add a webhook or an event.`}
			/>
			<ApiKeyManager
				principalId={agent.id}
				scopesFrom="agent"
				heading={`API tokens of ${agent.display_name}`}
				note={`An API token lets a script or an MCP client without OAuth act as ${agent.display_name}. It only proves who the agent is, and it has its own lifetime. The memberships of the agent decide what it can do.`}
				onChange={reload}
			/>
			<AccountRequests account={agent} principals={principals} onApproved={reload} />
			<MemberAccess
				member={agent}
				access={access}
				error={error}
				viewer={{ id: whoami.principal.id, admin: isOrgAdmin(whoami.principal) }}
				onRetry={reload}
			/>
		</>
	);
}

/**
 * The approval rule of the own mailbox of an agent or a service account, with its approved recipients and its
 * copy list (`directory.update_agent_mail_approval`). The settings of the mailbox show the same part.
 */
export function MailApprovalPart({
	agent,
	principals,
	onChanged,
}: {
	agent: Principal;
	principals: readonly Principal[];
	onChanged: () => void;
}) {
	return (
		<section className="admin-card-form" aria-label={`Mail approvals of ${agent.display_name}`}>
			<h3 className="subpanel-title">Mail approvals</h3>
			<AgentApprovals agent={agent} principals={principals} onSaved={onChanged} />
		</section>
	);
}

/** The outbound policy of an agent or a service account (`directory.update_agent_policy`). */
export function PolicyForm({
	agent,
	policy,
	onChanged,
}: {
	agent: Principal;
	policy: OutboundPolicy;
	onChanged: () => void;
}) {
	const toast = useToast();
	const [draft, setDraft] = useState(() => policyDraftFrom(policy));
	const [baseline, setBaseline] = useState(policy);
	// A stored change replaces a clean draft. An unsaved choice stays, and the form says so.
	if (!sameOutboundPolicy(policy, baseline)) {
		setDraft(draftAfterPolicyChange(draft, baseline, policy));
		setBaseline(policy);
	}
	const mode = draft.mode;
	const allowlist = draft.allowlistText;
	const dirty = policyDraftDirty(draft, policy);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const listId = useId();
	const hintId = useId();
	const groupName = useId();

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const entries = mode === "allowlist" ? parseAllowlist(allowlist) : [];
		if (mode === "allowlist") {
			if (entries.length === 0) return setError("Add at least one domain or address to the allowlist.");
			const invalid = invalidAllowlistEntries(entries);
			if (invalid.length > 0) return setError(`Not a domain or an address: ${invalid.join(", ")}`);
		}
		setBusy(true);
		setError(null);
		try {
			await api.call("directory.update_agent_policy", { principal_id: agent.id, mode, allowlist: entries });
			toast({ message: `Policy of ${agent.display_name} saved.` });
			onChanged();
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<form className="admin-card-form" onSubmit={submit} noValidate>
			<fieldset>
				<legend className="subpanel-title">Outbound policy</legend>
				{POLICY_MODES.map((option) => (
					<label key={option.mode} className="check-row">
						<input
							type="radio"
							name={groupName}
							value={option.mode}
							checked={mode === option.mode}
							onChange={() => setDraft((current) => ({ ...current, mode: option.mode }))}
							disabled={busy}
						/>
						<span>
							<strong>{option.title}</strong>
							<span className="check-hint">{option.hint}</span>
						</span>
					</label>
				))}
			</fieldset>
			{mode === "allowlist" && (
				<div className="field">
					<label htmlFor={listId} className="field-label">
						Allowed domains and addresses
					</label>
					<textarea
						id={listId}
						className="input textarea"
						rows={4}
						value={allowlist}
						onChange={(event) => setDraft((current) => ({ ...current, allowlistText: event.target.value }))}
						aria-describedby={hintId}
						disabled={busy}
						placeholder={"example.com\nada@partner.org"}
					/>
					<p id={hintId} className="field-hint">
						One domain or address on each line. A domain allows each address in it, and webhooks of the agent to that
						host. At most 100 entries.
					</p>
				</div>
			)}
			{dirty && (
				<p className="field-hint" role="status">
					This choice is not saved. The saved policy stays in force until you save.
				</p>
			)}
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
			<button type="submit" className="button button-primary" disabled={busy}>
				{busy ? "Saving…" : "Save policy"}
			</button>
		</form>
	);
}
