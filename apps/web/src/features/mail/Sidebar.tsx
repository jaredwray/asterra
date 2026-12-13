import type { Label, Mailbox } from "@asterra/contracts";
import { Fragment, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Icon } from "../../lib/icons.tsx";
import { Link } from "../../lib/router.tsx";
import { approvalsPath, MAIL_PATH, type MailView, screenerPath, viewPath } from "../../routes.ts";
import { MAIL_NAV_ID, MENU_BUTTON_ID } from "../../shell/nav.ts";
import { SidebarHeader } from "../../shell/SidebarHeader.tsx";
import { useSession } from "../auth/session.tsx";
import { draftStorage } from "../chat/drafts.ts";
import { useLabels } from "./data.ts";
import { type LabelTree, labelTreeKey, readLabelTree, toggleLabelRow, writeLabelTree } from "./labelTree.ts";
import { isExpanded, type MailboxEntry, mailboxNav } from "./mailboxNav.ts";
import { labelRows, navCount, SYSTEM_NAV, visibleLabelRows } from "./views.ts";

interface SidebarProps {
	/** The team mailbox, the delegated mailbox or the agent mailbox of the views, or null for the own mailbox. */
	mailboxId: string | null;
	/** The name of the open mailbox, for a row before the list of mailboxes loads. Null for the own mailbox. */
	mailboxName: string | null;
	/** The address of the open mailbox, for the line under the name of the sidebar. */
	address: string;
	/**
	 * The mailboxes that the person can use. The sidebar shows a row for each mailbox when a team mailbox,
	 * a delegated mailbox or an agent mailbox is in the list. Only owners and admins get agent mailboxes.
	 */
	mailboxes: readonly Mailbox[] | null;
	/** The mailboxes that the person expanded (true) or collapsed (false), by `mailboxKey`. */
	expanded: Readonly<Record<string, boolean>>;
	/**
	 * Expands or collapses a mailbox. Null goes back to the default: only the open mailbox is expanded, and on the
	 * overview no mailbox is.
	 */
	onSetExpanded: (key: string, expanded: boolean | null) => void;
	/** False when the person cannot change the mailbox: no label changes. */
	canModify: boolean;
	/** False when the person cannot send from the mailbox: no compose button. */
	canSend: boolean;
	/** The view that shows, or null in the settings view and the Screener view of the mailbox. */
	view: MailView | null;
	/**
	 * The Screener item of the open mailbox: the senders that wait, and true when the Screener view shows.
	 * Null when the sidebar does not show the item.
	 */
	screener: { pending: number; active: boolean } | null;
	/**
	 * The Approvals item: the mail of agents that waits for the approval of the person, in each mailbox, and
	 * true when the approvals view shows. Null when nothing waits and the view does not show.
	 */
	approvals: { pending: number; active: boolean } | null;
	/**
	 * The Overview item, for a person with more than one mailbox (`hasOverview`). `active` is true when the
	 * overview shows: no mailbox row is current then, and each row is collapsed until the person expands it.
	 * `loading` is true on the overview until the list of the mailboxes is there: the sidebar then shows no
	 * folders, because the mailbox rows that come are collapsed. Null when the person has no overview.
	 */
	overview: { active: boolean; loading: boolean } | null;
	labels: Label[] | null;
	labelsError: string | null;
	/** True when the person opened the Labels section. It is closed by default. It applies to each mailbox. */
	labelsOpen: boolean;
	/** Opens or closes the Labels section. The app saves the choice in the mail settings of the person. */
	onSetLabelsOpen: (open: boolean) => void;
	open: boolean;
	onCompose: () => void;
	onNewLabel: () => void;
	onDeleteLabel: (label: Label) => void;
	onClose: () => void;
}

/** The sidebar of Mail. At 900px and below it is part of the drawer that the menu button opens. */
export function Sidebar({
	mailboxId,
	mailboxName,
	address,
	mailboxes,
	expanded,
	onSetExpanded,
	canModify,
	canSend,
	view,
	screener,
	approvals,
	overview,
	labels,
	labelsError,
	labelsOpen,
	onSetLabelsOpen,
	open,
	onCompose,
	onNewLabel,
	onDeleteLabel,
	onClose,
}: SidebarProps) {
	const navRef = useRef<HTMLElement>(null);
	const wasOpen = useRef(open);
	const entries = mailboxNav(mailboxes, mailboxId, mailboxName);

	// The drawer at 900px and below: when it opens, the focus goes to its first item. When it closes, the
	// focus goes back to the menu button, if the focus was in the drawer.
	useEffect(() => {
		const nav = navRef.current;
		if (!nav || open === wasOpen.current) return;
		wasOpen.current = open;
		if (open) {
			nav.querySelector<HTMLElement>("a[href], button")?.focus();
		} else if (nav.contains(document.activeElement) || document.activeElement === document.body) {
			document.getElementById(MENU_BUTTON_ID)?.focus();
		}
	}, [open]);

	// The folders and labels of the open mailbox. Only the open mailbox can add or delete a label.
	const currentContents = (nested: boolean) => (
		<MailboxContents
			mailboxId={mailboxId}
			view={view}
			screener={screener}
			approvals={approvals}
			labels={labels}
			labelsError={labelsError}
			labelsOpen={labelsOpen}
			onSetLabelsOpen={onSetLabelsOpen}
			nested={nested}
			editable={canModify}
			onNewLabel={onNewLabel}
			onDeleteLabel={onDeleteLabel}
		/>
	);

	return (
		<>
			{open && (
				<button type="button" className="nav-backdrop" aria-label="Close the menu" tabIndex={-1} onClick={onClose} />
			)}
			<nav
				id={MAIL_NAV_ID}
				ref={navRef}
				className={open ? "sidebar sidebar-open" : "sidebar"}
				aria-label="Mailboxes, folders and labels"
			>
				<SidebarHeader title="Mail" subtitle={address} />
				{canSend && (
					<button type="button" className="compose-button" onClick={onCompose}>
						<Icon name="pencil" size={16} />
						Compose
					</button>
				)}
				{overview && (
					<ul className="nav-list">
						<li>
							<Link
								to={MAIL_PATH}
								className={overview.active ? "nav-item nav-item-active" : "nav-item"}
								aria-current={overview.active ? "page" : undefined}
							>
								<Icon name="home" />
								<span className="nav-name">Overview</span>
							</Link>
						</li>
					</ul>
				)}
				{entries ? (
					<ul className="nav-list nav-tree" aria-label="Mailboxes">
						{entries.map((entry) => {
							// The overview is in the mail app of the own mailbox, so that mailbox has the folders of the open
							// mailbox. But no mailbox row is current there: the Overview item is.
							const openMailbox = entry.id === mailboxId;
							const current = openMailbox && !overview?.active;
							const shown = isExpanded(entry, mailboxId, expanded, overview?.active);
							return (
								<MailboxNode
									key={entry.key}
									entry={entry}
									current={current}
									expanded={shown}
									onToggle={() => onSetExpanded(entry.key, !shown)}
									onOpen={() => onSetExpanded(entry.key, null)}
								>
									{shown &&
										(openMailbox ? (
											currentContents(true)
										) : (
											<OtherMailboxContents
												mailboxId={entry.id}
												labelsOpen={labelsOpen}
												onSetLabelsOpen={onSetLabelsOpen}
											/>
										))}
								</MailboxNode>
							);
						})}
					</ul>
				) : overview?.loading ? null : (
					currentContents(false)
				)}
				<p className="nav-hint">
					Press <kbd>?</kbd> for keyboard shortcuts.
				</p>
			</nav>
		</>
	);
}

/**
 * One mailbox row. The name opens the inbox of the mailbox. The chevron on the right expands or
 * collapses the folders and labels of the mailbox.
 */
function MailboxNode({
	entry,
	current,
	expanded,
	onToggle,
	onOpen,
	children,
}: {
	entry: MailboxEntry;
	current: boolean;
	expanded: boolean;
	onToggle: () => void;
	onOpen: () => void;
	children: ReactNode;
}) {
	const groupId = useId();
	// An agent mailbox of a service account gets the settings icon, as in Admin › Members. The mailbox of a
	// different person gets the icon of a person.
	const icon =
		entry.kind === "personal"
			? "mail"
			: entry.kind === "team"
				? "team"
				: entry.kind === "delegated"
					? "user"
					: entry.service
						? "settings"
						: "bot";
	// A screen reader also reads the address, "read only" for the mailbox of an agent, and whose mailbox a
	// delegated mailbox is.
	const note = entry.kind === "agent" ? "read only" : entry.kind === "delegated" ? "the mailbox of a person" : null;
	const extra = [entry.address, note].filter(Boolean).join(", ");
	return (
		<li className="nav-tree-node">
			<div className="nav-mailbox-row">
				<Link
					to={viewPath({ kind: "system", view: "inbox" }, entry.id)}
					className={current ? "nav-item nav-mailbox nav-mailbox-current" : "nav-item nav-mailbox"}
					aria-current={current ? "true" : undefined}
					title={entry.address ?? undefined}
					onClick={onOpen}
				>
					<Icon name={icon} />
					<span className="nav-name">
						{entry.name}
						{extra && <span className="visually-hidden">{`, ${extra}`}</span>}
					</span>
				</Link>
				<button
					type="button"
					className="icon-button icon-button-small nav-mailbox-toggle"
					aria-label={`Folders and labels of ${entry.name}`}
					title={expanded ? "Hide folders and labels" : "Show folders and labels"}
					aria-expanded={expanded}
					aria-controls={groupId}
					onClick={onToggle}
				>
					<Icon name="chevronDown" size={16} className={expanded ? "nav-chevron nav-chevron-open" : "nav-chevron"} />
				</button>
			</div>
			<div id={groupId} className="nav-tree-children" hidden={!expanded}>
				{children}
			</div>
		</li>
	);
}

/**
 * The folders and labels of an expanded mailbox that is not open. The labels load when the mailbox
 * expands. The links open the mailbox. Label changes are only in the open mailbox.
 */
function OtherMailboxContents({
	mailboxId,
	labelsOpen,
	onSetLabelsOpen,
}: {
	mailboxId: string | null;
	labelsOpen: boolean;
	onSetLabelsOpen: (open: boolean) => void;
}) {
	const { labels, error } = useLabels(mailboxId);
	return (
		<MailboxContents
			mailboxId={mailboxId}
			view={null}
			labels={labels}
			labelsError={error}
			labelsOpen={labelsOpen}
			onSetLabelsOpen={onSetLabelsOpen}
			nested
			editable={false}
		/>
	);
}

/**
 * What the person collapsed in the labels of one mailbox, and a function that changes it. The browser keeps
 * it for the next visit.
 */
function useLabelTree(mailboxId: string | null): [LabelTree, (tree: LabelTree) => void] {
	const { whoami } = useSession();
	const key = labelTreeKey(whoami.principal.id, mailboxId);
	const [stored, setStored] = useState(() => ({ key, tree: readLabelTree(draftStorage(), key) }));
	let current = stored;
	if (stored.key !== key) {
		// A different mailbox: read its state.
		current = { key, tree: readLabelTree(draftStorage(), key) };
		setStored(current);
	}
	const update = (tree: LabelTree) => {
		writeLabelTree(draftStorage(), key, tree);
		setStored({ key, tree });
	};
	return [current.tree, update];
}

/** The system folders and the labels of one mailbox. */
function MailboxContents({
	mailboxId,
	view,
	screener = null,
	approvals = null,
	labels,
	labelsError,
	labelsOpen,
	onSetLabelsOpen,
	nested,
	editable,
	onNewLabel,
	onDeleteLabel,
}: {
	mailboxId: string | null;
	/** The view that shows, or null when the mailbox is not open. */
	view: MailView | null;
	/** The Screener item, after the inbox. Only the open mailbox shows it. */
	screener?: { pending: number; active: boolean } | null;
	/** The Approvals item, after the Screener. Only the open mailbox shows it. */
	approvals?: { pending: number; active: boolean } | null;
	labels: Label[] | null;
	labelsError: string | null;
	labelsOpen: boolean;
	onSetLabelsOpen: (open: boolean) => void;
	/** True under a mailbox row: the heading of the labels is one level lower. */
	nested: boolean;
	/** True when the person can add and delete labels here. */
	editable: boolean;
	onNewLabel?: () => void;
	onDeleteLabel?: (label: Label) => void;
}) {
	const byId = new Map((labels ?? []).map((label) => [label.id, label]));
	const [tree, setTree] = useLabelTree(mailboxId);
	const rows = labelRows(labels ?? []);
	const shown = visibleLabelRows(rows, tree.collapsed);
	const listId = useId();
	const Heading = nested ? "h3" : "h2";
	return (
		<>
			<ul className="nav-list">
				{SYSTEM_NAV.map((item) => {
					const active = view?.kind === "system" && view.view === item.view;
					const count = navCount(item, byId);
					return (
						<Fragment key={item.view}>
							<li>
								<Link
									to={viewPath({ kind: "system", view: item.view }, mailboxId)}
									className={active ? "nav-item nav-item-active" : "nav-item"}
									aria-current={active ? "page" : undefined}
								>
									<Icon name={item.icon} />
									<span className="nav-name">{item.title}</span>
									{count > 0 && (
										<span className="nav-count">
											{count}
											<span className="visually-hidden">
												{item.count?.of === "total" ? " conversations" : " unread"}
											</span>
										</span>
									)}
								</Link>
							</li>
							{/* The Screener of the open mailbox comes after its inbox. */}
							{item.view === "inbox" && screener && (
								<li>
									<Link
										to={screenerPath(mailboxId)}
										className={screener.active ? "nav-item nav-item-active" : "nav-item"}
										aria-current={screener.active ? "page" : undefined}
									>
										<Icon name="shield" />
										<span className="nav-name">Screener</span>
										{screener.pending > 0 && (
											<span className="nav-count">
												{screener.pending}
												<span className="visually-hidden">
													{screener.pending === 1 ? " sender waits" : " senders wait"}
												</span>
											</span>
										)}
									</Link>
								</li>
							)}
							{/* The approvals are for each mailbox. The item is with the open mailbox, after its Screener. */}
							{item.view === "inbox" && approvals && (
								<li>
									<Link
										to={approvalsPath()}
										className={approvals.active ? "nav-item nav-item-active" : "nav-item"}
										aria-current={approvals.active ? "page" : undefined}
									>
										<Icon name="check" />
										<span className="nav-name">Approvals</span>
										{approvals.pending > 0 && (
											<span className="nav-count">
												{approvals.pending}
												<span className="visually-hidden">
													{approvals.pending === 1 ? " mail of an agent waits" : " mails of agents wait"}
												</span>
											</span>
										)}
									</Link>
								</li>
							)}
						</Fragment>
					);
				})}
			</ul>
			<div className={nested ? "nav-section nav-section-nested" : "nav-section"}>
				<Heading className="nav-heading">
					<button
						type="button"
						className="nav-heading-toggle"
						aria-expanded={labelsOpen}
						aria-controls={listId}
						title={labelsOpen ? "Hide the labels" : "Show the labels"}
						onClick={() => onSetLabelsOpen(!labelsOpen)}
					>
						Labels
						<Icon
							name="chevronDown"
							size={14}
							className={labelsOpen ? "nav-chevron" : "nav-chevron nav-chevron-closed"}
						/>
					</button>
				</Heading>
				{editable && onNewLabel && (
					<button
						type="button"
						className="icon-button icon-button-small"
						aria-label="New label"
						title="New label"
						onClick={onNewLabel}
					>
						<Icon name="plus" size={15} />
					</button>
				)}
			</div>
			{labelsError && labels === null && labelsOpen && <p className="nav-error">Labels are not available.</p>}
			<ul id={listId} className="nav-list" hidden={!labelsOpen}>
				{shown.map((row) => {
					// A nested label is 16px more to the right for each level. The 9px is the padding of a row.
					const indent = row.depth > 0 ? { paddingInlineStart: `${9 + row.depth * 16}px` } : undefined;
					const label = row.label;
					const open = !tree.collapsed.has(row.path);
					// The button that collapses the nested labels of the row. A screen reader reads the full path.
					const toggle = row.hasChildren && (
						<button
							type="button"
							className="icon-button icon-button-small nav-label-toggle"
							aria-label={`Nested labels of ${row.parent}${row.name}`}
							title={open ? "Hide the nested labels" : "Show the nested labels"}
							aria-expanded={open}
							onClick={() => setTree(toggleLabelRow(tree, row.path))}
						>
							<Icon name="chevronDown" size={16} className={open ? "nav-chevron" : "nav-chevron nav-chevron-closed"} />
						</button>
					);
					if (!label) {
						// A group row: a parent path that is not a label. It is text, not a link.
						return (
							<li key={row.key} className="nav-label-row">
								<span className="nav-item nav-group" style={indent}>
									<Icon name="folder" />
									<span className="nav-name">
										<span aria-hidden="true">{row.name}</span>
										<span className="visually-hidden">{`${row.parent}${row.name}`}</span>
									</span>
								</span>
								{toggle}
							</li>
						);
					}
					const active = view?.kind === "label" && view.labelId === label.id;
					return (
						<li key={row.key} className="nav-label-row">
							<Link
								to={viewPath({ kind: "label", labelId: label.id }, mailboxId)}
								className={active ? "nav-item nav-item-active" : "nav-item"}
								aria-current={active ? "page" : undefined}
								style={indent}
								title={label.name}
							>
								<Icon name="tag" />
								{row.parent ? (
									// A screen reader reads the full path, for example Clients/Northwind.
									<span className="nav-name">
										<span aria-hidden="true">{row.name}</span>
										<span className="visually-hidden">{label.name}</span>
									</span>
								) : (
									<span className="nav-name">{row.name}</span>
								)}
								{label.threads_unread > 0 && (
									<span className="nav-count">
										{label.threads_unread}
										<span className="visually-hidden"> unread</span>
									</span>
								)}
							</Link>
							{editable && onDeleteLabel && (
								<button
									type="button"
									className="icon-button icon-button-small nav-label-delete"
									aria-label={`Delete label ${label.name}`}
									title="Delete label"
									onClick={() => onDeleteLabel(label)}
								>
									<Icon name="trash" size={16} />
								</button>
							)}
							{toggle}
						</li>
					);
				})}
				{labels !== null && rows.length === 0 && <li className="nav-empty">No labels yet.</li>}
			</ul>
		</>
	);
}
