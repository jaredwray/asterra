import type { Label, Mailbox, MailSettings } from "@asterra/contracts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { lazyPage, PageLoading } from "../../lib/lazyPage.tsx";
import { setPageTitle } from "../../lib/pageTitle.ts";
import { navigate } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { useOnChange } from "../../lib/useOnChange.ts";
import { type ApprovalsTab, type MailView, mailboxKindOf, type ScreenerTab, viewPath } from "../../routes.ts";
import { SEARCH_INPUT_ID } from "../../shell/nav.ts";
import { useSession } from "../auth/session.tsx";
import { showApprovals, usePendingDrafts } from "./approvals.ts";
import type { SendResult } from "./Composer.tsx";
import { Composer, usePreloadComposer } from "./ComposerLoader.tsx";
import { type Draft, newDraft } from "./compose.ts";
import { useInboxSplits, useLabels, useMailboxSettings, useProfilePoll } from "./data.ts";
import { FocusReply } from "./FocusReply.tsx";
import { focusMode } from "./focusReply.ts";
import { DeleteLabelDialog, NewLabelDialog } from "./LabelDialogs.tsx";
import { MailPane } from "./MailPane.tsx";
import { MailboxProvider, MailboxRightsProvider } from "./mailbox.tsx";
import { defaultFromId, fallbackMailboxName, fromOptions, mailboxRights } from "./mailboxNav.ts";
import { hasOverview } from "./overview.ts";
import { ShortcutHelp } from "./ShortcutHelp.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { showScreener } from "./screener.ts";
import { activeSplitId } from "./splits.ts";
import { useShortcuts } from "./useShortcuts.ts";
import { viewQuery, viewTitle } from "./views.ts";

type MailDialog = { type: "help" } | { type: "new-label" } | { type: "delete-label"; label: Label } | null;

/**
 * The open composer: its draft, the mailbox that sends it at first, and the signature of that mailbox. The
 * signature is null when it did not load yet: the composer then reads it.
 */
interface Composing {
	draft: Draft;
	from: string | null;
	signature: string | null;
}

// The settings view, the Screener view and the approvals view are separate chunks: a person opens them seldom.
const Approvals = lazyPage(() => import("./Approvals.tsx").then((module) => module.Approvals));
const MailboxSettings = lazyPage(() => import("./MailboxSettings.tsx").then((module) => module.MailboxSettings));
const Screener = lazyPage(() => import("./Screener.tsx").then((module) => module.Screener));
// The overview is only for a person with more than one mailbox, so each other person never loads it.
const MailOverview = lazyPage(() => import("./MailOverview.tsx").then((module) => module.MailOverview));

interface MailAppProps {
	/**
	 * `view` is null for the settings view and the Screener view of the mailbox, and for the approvals view.
	 * `screener` is set for the Screener view. `approvals` is set for the approvals view. `focus` is true for
	 * Focus in the view. `overview` is set for the overview of Mail, in the mail app of the own mailbox.
	 */
	route: {
		mailboxId: string | null;
		view: MailView | null;
		threadId: string | null;
		screener?: ScreenerTab;
		approvals?: { tab: ApprovalsTab; draftId: string | null };
		focus?: true;
		overview?: true;
	};
	/** The mailboxes that the person can use, from the shell: the list stays when the mailbox changes. */
	mailboxes: readonly Mailbox[] | null;
	/** True when the newest read of the mailboxes failed. */
	mailboxesFailed: boolean;
	/** Reads the mailboxes again: after a failed read, or after a read of the overview found a mailbox that is gone. */
	onReloadMailboxes: () => void;
	/** Loads the mailboxes again, after a change of the members of a team mailbox in its settings view. */
	onMailboxesChanged: () => void;
	/** The mail settings of the person, from the shell: they stay when the mailbox changes. Null while they load. */
	mailSettings: MailSettings | null;
	/** Keeps the mail settings that the settings view saved. */
	onMailSettingsSaved: (settings: MailSettings) => void;
	/** Opens or closes the Labels section of the sidebar, and saves the choice in the mail settings. */
	onSetLabelsOpen: (open: boolean) => void;
	/** The mailboxes of the sidebar that the person expanded or collapsed, from the shell: the state stays when the mailbox changes. */
	expandedMailboxes: Readonly<Record<string, boolean>>;
	/** Expands or collapses a mailbox in the sidebar. Null goes back to the default. */
	onSetExpanded: (key: string, expanded: boolean | null) => void;
	navOpen: boolean;
	onCloseNav: () => void;
}

/**
 * The Mail product, for one mailbox: the own mailbox of the person, a team mailbox, the mailbox of a
 * person who lets the person use it, or the mailbox of an agent, which an owner or an admin can only read.
 * It owns the
 * data that each view shares: the profile poll, the labels, the composer and the dialogs. The pane
 * for the current view has a key, so a new view starts clean. The shell gives this component a key
 * for each mailbox, so no data of one mailbox shows in a different one.
 */
export function MailApp({
	route,
	mailboxes,
	mailboxesFailed,
	onReloadMailboxes,
	onMailboxesChanged,
	mailSettings,
	onMailSettingsSaved,
	onSetLabelsOpen,
	expandedMailboxes,
	onSetExpanded,
	navOpen,
	onCloseNav,
}: MailAppProps) {
	const { whoami } = useSession();
	const toast = useToast();
	const [refreshKey, setRefreshKey] = useState(0);
	const bump = useCallback(() => setRefreshKey((key) => key + 1), []);
	const { mailboxId } = route;
	const { profile, sync } = useProfilePoll(mailboxId, bump);
	const { labels, error: labelsError, reload: reloadLabels } = useLabels(mailboxId);
	const { splits, loaded: splitsLoaded, reload: reloadSplits } = useInboxSplits(mailboxId);
	/** The split tab that the person chose last. The inbox shows the first split until they choose one. */
	const [chosenSplit, setChosenSplit] = useState<string | null>(null);
	// The Labels section is closed until the person opens it, and also while the settings load. The choice is a
	// mail setting of the person, so it stays after a sign-out and on each browser (`mailSettingsSync.ts`).
	const labelsOpen = mailSettings?.sidebar.labels_expanded ?? false;
	const { settings: mailboxSettings, set: setMailboxSettings } = useMailboxSettings(mailboxId);
	const listed = mailboxId ? (mailboxes?.find((mailbox) => mailbox.id === mailboxId) ?? null) : null;
	// The list of the mailboxes names the kind. Before it loads, the path of the mailbox does.
	const kind = listed?.kind ?? mailboxKindOf(mailboxId);
	const rights = useMemo(() => mailboxRights(mailboxes, mailboxId), [mailboxes, mailboxId]);
	// The mail that waits for the approval of the person, in each mailbox, and the mail of the person that waits.
	const { drafts: pendingDrafts, own: ownDrafts, reload: reloadPendingDrafts } = usePendingDrafts(refreshKey);
	const [composing, setComposing] = useState<Composing | null>(null);
	const [dialog, setDialog] = useState<MailDialog>(null);
	const closeNavRef = useRef(onCloseNav);
	usePreloadComposer();

	useEffect(() => {
		closeNavRef.current = onCloseNav;
	});

	useOnChange(refreshKey, () => {
		void reloadLabels();
		void reloadSplits();
	});

	/** After a change in this tab: get the labels, the list and the thread again. */
	const onChanged = useCallback(() => {
		bump();
		void sync();
	}, [bump, sync]);

	const labelsById = useMemo(() => new Map((labels ?? []).map((label) => [label.id, label])), [labels]);
	// The address of the mailbox. A reply from a team mailbox leaves out the team address, not the person's.
	const myAddress = profile?.address ?? (mailboxId ? (listed?.address ?? "") : whoami.principal.address);
	const mailboxName = mailboxId
		? (profile?.display_name ?? listed?.display_name ?? fallbackMailboxName(mailboxId))
		: null;
	const { view } = route;
	const inInbox = view?.kind === "system" && view.view === "inbox";
	const inboxSplits = inInbox ? splits : [];
	const split = activeSplitId(inboxSplits, chosenSplit);
	// Focus works in each view with a reply and a Done (`focusMode`). Its path in a different view goes to the
	// list of the view.
	const focus =
		route.focus && view
			? focusMode(view, view.kind === "label" ? (labelsById.get(view.labelId)?.name ?? null) : null)
			: null;
	const focusRedirect = route.focus && view && !focus ? viewPath(view, mailboxId) : null;
	useEffect(() => {
		if (focusRedirect) navigate(focusRedirect, { replace: true });
	}, [focusRedirect]);
	const title = view
		? focus
			? `Focus: ${viewTitle(view, labels)}`
			: viewTitle(view, labels)
		: route.screener
			? "Screener"
			: route.approvals
				? "Approvals"
				: route.overview
					? "Mail overview"
					: "Settings";
	// The list of the mailboxes tells who gets the overview. True on the overview until the list is there.
	const overviewLoading = route.overview === true && mailboxes === null && !mailboxesFailed;
	const screenerEnabled = mailboxSettings?.screener.enabled ?? false;
	const screenerPending = profile?.screener_pending ?? 0;
	const inboxUnread = labelsById.get("INBOX")?.threads_unread ?? profile?.inbox_unread ?? 0;

	// The overview sets its own title, with the unread mail of each mailbox. Until its chunk shows, this title
	// replaces the title of the page before. A layout effect comes before the effect of the overview.
	useLayoutEffect(() => {
		if (route.overview) setPageTitle("Mail overview – Asterra");
	}, [route.overview]);
	useEffect(() => {
		if (route.overview) return;
		const mailbox = mailboxName ? ` – ${mailboxName}` : "";
		setPageTitle(`${title}${inboxUnread > 0 ? ` (${inboxUnread})` : ""}${mailbox} – Asterra`);
	}, [title, inboxUnread, mailboxName, route.overview]);

	// The addresses that the person can send from, and the one that a new message in this mailbox comes from.
	const senders = useMemo(
		() =>
			fromOptions(
				mailboxes,
				whoami.principal,
				mailboxId && rights.send ? { id: mailboxId, display_name: mailboxName ?? "", address: myAddress } : null,
			),
		[mailboxes, whoami.principal, mailboxId, rights.send, mailboxName, myAddress],
	);
	// The aliases of this mailbox that the person can send from. A reply never goes to them.
	const myAliases = useMemo(
		() => senders.filter((option) => option.id === mailboxId && option.alias).map((option) => option.address),
		[senders, mailboxId],
	);
	const defaultFrom = defaultFromId(mailboxId, mailSettings?.default_from ?? {}, senders, whoami.principal.id);
	// The signature of the default From, when it is not this mailbox.
	const { settings: fromSettings } = useMailboxSettings(defaultFrom, defaultFrom !== mailboxId);
	const signature = mailboxSettings?.signature ?? null;
	const fromSignature = defaultFrom === mailboxId ? signature : (fromSettings?.signature ?? null);
	const compose = useCallback(
		(next?: Draft) => {
			// Nobody sends from the mailbox of an agent except the agent.
			if (!rights.send) return;
			closeNavRef.current();
			// A reply comes from the mailbox of its conversation. A new message and a forward come from the default
			// From of this mailbox. The signature of the mailbox that sends goes into the draft. The person can
			// change it there.
			const draft = next ?? newDraft();
			setComposing(
				draft.replyToMessageId === null
					? { draft, from: defaultFrom, signature: fromSignature }
					: { draft, from: mailboxId, signature },
			);
		},
		[rights.send, defaultFrom, fromSignature, mailboxId, signature],
	);

	// The list has the shortcuts of Mail. The settings view keeps the ones that do not need a list.
	useShortcuts((event) => {
		if (view) return;
		switch (event.key) {
			case "c":
				compose();
				break;
			case "u":
				navigate(viewPath({ kind: "system", view: "inbox" }, mailboxId));
				break;
			case "/":
				document.getElementById(SEARCH_INPUT_ID)?.focus();
				break;
			case "?":
				setDialog({ type: "help" });
				break;
			default:
				return;
		}
		event.preventDefault();
	});

	function sent(result: SendResult) {
		setComposing(null);
		const failed = result.recipients.filter((recipient) => recipient.status === "failed");
		toast(
			failed.length > 0
				? {
						message: `Message sent, but delivery failed for ${failed.map((r) => r.address).join(", ")}.`,
						tone: "error",
					}
				: { message: "Message sent." },
		);
		onChanged();
	}

	return (
		<MailboxProvider value={mailboxId}>
			<MailboxRightsProvider value={rights}>
				<div className="mail-layout">
					<Sidebar
						mailboxId={mailboxId}
						mailboxName={mailboxName}
						address={myAddress}
						mailboxes={mailboxes}
						expanded={expandedMailboxes}
						onSetExpanded={onSetExpanded}
						canModify={rights.modify}
						canSend={rights.send}
						view={view}
						screener={
							showScreener(screenerEnabled, screenerPending)
								? { pending: screenerPending, active: route.screener !== undefined }
								: null
						}
						approvals={
							showApprovals(pendingDrafts?.length ?? 0, route.approvals !== undefined, ownDrafts?.length ?? 0)
								? { pending: pendingDrafts?.length ?? 0, active: route.approvals !== undefined }
								: null
						}
						overview={
							hasOverview(mailboxes) || route.overview
								? { active: route.overview === true, loading: overviewLoading }
								: null
						}
						labels={labels}
						labelsError={labelsError}
						labelsOpen={labelsOpen}
						onSetLabelsOpen={onSetLabelsOpen}
						open={navOpen}
						onCompose={() => compose()}
						onNewLabel={() => setDialog({ type: "new-label" })}
						onDeleteLabel={(label) => setDialog({ type: "delete-label", label })}
						onClose={onCloseNav}
					/>
					{focusRedirect ? null : focus && view ? (
						<FocusReply
							key={`focus ${viewPath(view)}`}
							view={view}
							query={viewQuery(view, labels)}
							viewTitle={viewTitle(view, labels)}
							mode={focus}
							mailboxName={mailboxName}
							labelsById={labelsById}
							myAddress={myAddress}
							myAliases={myAliases}
							refreshKey={refreshKey}
							onChanged={onChanged}
							onCompose={compose}
							onShowHelp={() => setDialog({ type: "help" })}
							composer={{
								mailDomains: profile?.mail_domains ?? null,
								fromOptions: senders,
								signature,
								onPending: () => void reloadPendingDrafts(),
							}}
						/>
					) : view ? (
						<MailPane
							// A new split starts a new list: the selection and the cursor belong to the rows of one split.
							key={`${viewPath(view)} ${split ?? ""}`}
							splits={inboxSplits}
							splitsPending={inInbox && !splitsLoaded}
							split={split}
							onSplit={setChosenSplit}
							mailboxName={mailboxName}
							autoDeleteDays={mailboxSettings?.auto_delete.effective_days ?? null}
							view={view}
							threadId={route.threadId}
							query={viewQuery(view, labels)}
							title={title}
							labels={labels}
							labelsById={labelsById}
							myAddress={myAddress}
							myAliases={myAliases}
							refreshKey={refreshKey}
							onChanged={onChanged}
							onCompose={compose}
							onShowHelp={() => setDialog({ type: "help" })}
						/>
					) : route.screener ? (
						<Screener
							mailboxId={mailboxId}
							tab={route.screener}
							title={mailboxName ? `${mailboxName}: Screener` : "Screener"}
							enabled={screenerEnabled}
							rights={rights}
							refreshKey={refreshKey}
							onChanged={onChanged}
						/>
					) : overviewLoading ? (
						// Until the list of the mailboxes is there, the chunk of the overview does not load: the shell
						// sends a person with one mailbox to the inbox.
						<PageLoading />
					) : route.overview ? (
						<MailOverview
							mailboxes={mailboxes}
							mailboxesFailed={mailboxesFailed}
							onReloadMailboxes={onReloadMailboxes}
							ownProfile={profile}
							pendingDrafts={pendingDrafts}
							ownDrafts={ownDrafts}
						/>
					) : route.approvals ? (
						<Approvals
							tab={route.approvals.tab}
							draftId={route.approvals.draftId}
							drafts={pendingDrafts}
							own={ownDrafts}
							mailboxes={mailboxes}
							onDecided={() => {
								void reloadPendingDrafts();
								onChanged();
							}}
						/>
					) : (
						<MailboxSettings
							mailbox={{
								id: mailboxId,
								kind,
								address: myAddress,
								display_name: mailboxName ?? whoami.principal.display_name,
							}}
							title={mailboxName ? `${mailboxName}: Settings` : "Settings"}
							rights={rights}
							mailboxes={mailboxes}
							senders={senders}
							refreshKey={refreshKey}
							onSettingsSaved={setMailboxSettings}
							onMailSettingsSaved={onMailSettingsSaved}
							onMembersChanged={onMailboxesChanged}
							onChanged={onChanged}
						/>
					)}
					{composing && rights.send && (
						<Composer
							key={composing.draft.key}
							draft={composing.draft}
							mailDomains={profile?.mail_domains ?? null}
							fromOptions={senders}
							initialFrom={composing.from}
							signature={composing.signature}
							onClose={() => setComposing(null)}
							onSent={sent}
							onPending={() => void reloadPendingDrafts()}
						/>
					)}
					{dialog?.type === "help" && <ShortcutHelp onClose={() => setDialog(null)} />}
					{dialog?.type === "new-label" && (
						<NewLabelDialog
							onClose={() => setDialog(null)}
							onCreated={(label) => {
								setDialog(null);
								toast({ message: `Label “${label.name}” created.` });
								onChanged();
							}}
						/>
					)}
					{dialog?.type === "delete-label" && (
						<DeleteLabelDialog
							label={dialog.label}
							onClose={() => setDialog(null)}
							onDeleted={() => {
								if (view?.kind === "label" && view.labelId === dialog.label.id) {
									navigate(viewPath({ kind: "system", view: "inbox" }, mailboxId));
								}
								toast({ message: `Label “${dialog.label.name}” deleted.` });
								onChanged();
							}}
						/>
					)}
				</div>
			</MailboxRightsProvider>
		</MailboxProvider>
	);
}
