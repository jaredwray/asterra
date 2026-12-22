import { MAILBOX_MEMBER_SCOPES, type MailboxMemberScope, type TeamMailbox } from "@asterra/contracts";
import { useId, useState } from "react";
import { AccessControl } from "../../lib/AccessControl.tsx";
import { api, errorMessage } from "../../lib/api.ts";
import {
	EVERYONE,
	MEMBERS_OR_EVERYONE,
	type OpenKinds,
	openKindsOf,
	openKindsText,
	PEOPLE_ONLY,
} from "../../lib/generalAccess.ts";
import { useToast } from "../../lib/toast.tsx";
import {
	everyoneMailboxHint,
	MAILBOX_SCOPE_NAMES,
	memberScopes,
	scopesText,
	toggleMemberScope,
} from "./mailboxScopes.ts";

/**
 * Who can use a shared mailbox without a membership (`directory.set_team_mailbox_access`): only the members, or
 * everyone in the organization with Read, Change and Send. A change applies at once. Admin › Shared mailboxes and
 * the settings of the mailbox in Mail show this part above the members, for an owner or an admin.
 */
export function SharedMailboxAccess({
	mailbox,
	onChanged,
}: {
	mailbox: TeamMailbox;
	/** Called with the mailbox that the operation returned. */
	onChanged: (mailbox: TeamMailbox) => void;
}) {
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const headingId = useId();
	const name = mailbox.display_name;
	const scopes = memberScopes(mailbox.everyone_scopes);
	const everyone = scopes.length > 0;

	async function set(next: readonly MailboxMemberScope[], open: OpenKinds) {
		setBusy(true);
		setError(null);
		try {
			const { team_mailbox } = await api.call("directory.set_team_mailbox_access", {
				mailbox_id: mailbox.id,
				everyone_scopes: [...next],
				...openKindsOf(open),
			});
			toast({
				message:
					next.length > 0
						? `${EVERYONE} can now ${scopesText(next)} in ${name}. ${openKindsText(open) ?? ""}`.trim()
						: `Only the members can use ${name} now.`,
			});
			onChanged(team_mailbox);
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel" aria-labelledby={headingId}>
			<h2 id={headingId} className="panel-title">
				General access
			</h2>
			<div className="panel-card">
				<AccessControl
					name={name}
					audience={everyone ? "organization" : "members"}
					options={MEMBERS_OR_EVERYONE}
					icon={everyone ? "team" : "lock"}
					hint={everyoneMailboxHint(scopes, mailbox)}
					open={mailbox}
					canChange
					busy={busy}
					// An admin adds Change and Send. The first choice lets each person read only, as for a shared drive.
					onAudience={(next) => void set(next === "organization" ? ["mail.read"] : [], PEOPLE_ONLY)}
					onOpen={(open) => void set(scopes, open)}
					level={
						everyone && (
							<fieldset className="scope-inline">
								<legend className="visually-hidden">What everyone in the organization can do in {name}</legend>
								{MAILBOX_MEMBER_SCOPES.map((scope) => {
									const next = toggleMemberScope(scopes, scope);
									return (
										<label key={scope} className="check-row check-row-inline">
											<input
												type="checkbox"
												className="checkbox"
												checked={scopes.includes(scope)}
												onChange={() => next && void set(next, mailbox)}
												// One scope stays. The choice "Only members" takes the access away.
												disabled={busy || next === null}
											/>
											<span>{MAILBOX_SCOPE_NAMES[scope]}</span>
										</label>
									);
								})}
							</fieldset>
						)
					}
				/>
				{error && (
					<p className="form-error" role="alert">
						{error}
					</p>
				)}
			</div>
		</section>
	);
}
