import { ASSIGNMENT_LIMITS, type AssignmentListItem } from "@asterra/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { shortDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { setPageTitle } from "../../lib/pageTitle.ts";
import { Link, navigate } from "../../lib/router.tsx";
import { approvalsPath, chatPath, JOB_FILTERS, type JobFilter, jobsPath } from "../../routes.ts";
import { PageHeader } from "../../shell/PageHeader.tsx";
import { useSession } from "../auth/session.tsx";
import { stateText, waitingText } from "./assignments.ts";
import { assignedEmptyText, JOB_FILTER_LABELS, sourceText, threadTarget } from "./jobs.ts";
import "./assignments.css";

interface Lists {
	waiting: AssignmentListItem[];
	assigned: AssignmentListItem[];
	nextCursor: string | null;
}

/**
 * The Jobs page: the jobs whose reply waits for the approval of the person, then the jobs that the person gave to
 * agents, with what each waits on now. The page calls only assignments.list, so an agent with the same token sees the
 * same lists. It loads again when the window gets the focus.
 */
export function JobsPage({ filter }: { filter: JobFilter }) {
	const selfId = useSession().whoami.principal.id;
	const [lists, setLists] = useState<Lists | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	// A load from before a new tab can end after the load of the new tab. Its result must not replace the new lists.
	const generation = useRef(0);
	// The number of jobs that "Assigned by me" shows. A load on the focus of the window does not remove the pages of More.
	const shown = useRef(0);
	shown.current = lists?.assigned.length ?? 0;

	useEffect(() => {
		setPageTitle(`${JOB_FILTER_LABELS[filter]} jobs – Asterra`);
	}, [filter]);

	const load = useCallback(async () => {
		const started = ++generation.current;
		setError(null);
		try {
			const [waiting, assigned] = await Promise.all([
				api.call("assignments.list", { view: "waiting_on_me" }),
				api.call("assignments.list", {
					state: filter,
					include_waiting_on: "true",
					limit: ASSIGNMENT_LIMITS.derivedPage,
				}),
			]);
			if (started !== generation.current) return;
			setLists({ waiting: waiting.assignments, assigned: assigned.assignments, nextCursor: assigned.next_cursor });
		} catch (caught) {
			if (started === generation.current) setError(errorMessage(caught));
		}
	}, [filter]);

	useEffect(() => {
		setLists(null);
		void load();
		const onFocus = () => {
			if (shown.current <= ASSIGNMENT_LIMITS.derivedPage) void load();
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [load]);

	async function loadMore(cursor: string) {
		const started = generation.current;
		setLoadingMore(true);
		try {
			const page = await api.call("assignments.list", {
				state: filter,
				include_waiting_on: "true",
				limit: ASSIGNMENT_LIMITS.derivedPage,
				cursor,
			});
			if (started !== generation.current) return;
			setLists((current) =>
				current
					? { ...current, assigned: [...current.assigned, ...page.assignments], nextCursor: page.next_cursor }
					: current,
			);
		} catch (caught) {
			if (started === generation.current) setError(errorMessage(caught));
		} finally {
			setLoadingMore(false);
		}
	}

	return (
		<main id="main" className="page-main jobs-page" tabIndex={-1}>
			<PageHeader title="Jobs" icon="bot" />
			<div className="page jobs-body">
				{lists === null && !error && (
					<p className="jobs-state" role="status">
						Loading jobs…
					</p>
				)}
				{error && (
					<div className="jobs-state" role="alert">
						<p className="form-error">The jobs did not load. {error}</p>
						<button type="button" className="button button-small" onClick={() => void load()}>
							Try again
						</button>
					</div>
				)}
				{lists && (
					<>
						<section className="jobs-section" aria-labelledby="jobs-waiting">
							<h2 id="jobs-waiting" className="jobs-heading">
								Waiting on me
								{lists.waiting.length > 0 && <span className="jobs-count">{lists.waiting.length}</span>}
							</h2>
							{lists.waiting.length === 0 ? (
								<p className="jobs-empty">No reply of an agent waits for your approval.</p>
							) : (
								<ul className="jobs-list" aria-label="Jobs that wait on me">
									{lists.waiting.map((item) => (
										<JobRow key={item.id} item={item} selfId={selfId} review />
									))}
								</ul>
							)}
						</section>
						<section className="jobs-section" aria-labelledby="jobs-assigned">
							<h2 id="jobs-assigned" className="jobs-heading">
								Assigned by me
							</h2>
							<nav className="jobs-filters" aria-label="Job filters">
								{JOB_FILTERS.map((value) => (
									<Link
										key={value}
										to={jobsPath(value)}
										className="jobs-filter"
										aria-current={value === filter ? "page" : undefined}
									>
										{JOB_FILTER_LABELS[value]}
									</Link>
								))}
							</nav>
							{lists.assigned.length === 0 ? (
								<div className="jobs-empty jobs-empty-icon">
									<Icon name="bot" size={24} />
									<p>{assignedEmptyText(filter)}</p>
								</div>
							) : (
								<ul className="jobs-list" aria-label={`${JOB_FILTER_LABELS[filter]} jobs that I assigned`}>
									{lists.assigned.map((item) => (
										<JobRow key={item.id} item={item} selfId={selfId} />
									))}
								</ul>
							)}
							{lists.nextCursor && (
								<p className="jobs-more">
									<button
										type="button"
										className="button"
										disabled={loadingMore}
										onClick={() => lists.nextCursor && void loadMore(lists.nextCursor)}
									>
										{loadingMore ? "Loading…" : "More"}
									</button>
								</p>
							)}
						</section>
					</>
				)}
			</div>
		</main>
	);
}

/**
 * Opens the first message of a chat thread. The job has the id of the message, not its seq, so a read of the thread
 * gives the seq. When the read fails, the room opens.
 */
async function openChatThread(source: AssignmentListItem["source"]): Promise<void> {
	// Only the last click opens a page: the read of an earlier click can end after it.
	const click = ++chatClicks;
	let path = chatPath(source.owner_id);
	try {
		const { parent } = await api.call("chat.list_replies", {
			room_id: source.owner_id,
			message_id: source.thread_id,
			limit: 1,
		});
		path = chatPath(source.owner_id, parent.seq);
	} catch {
		// The room opens.
	}
	if (click === chatClicks) navigate(path);
}

/** The number of the last click of **Open the thread** on a chat job. */
let chatClicks = 0;

/** One job: its state, its agent, what it waits on, and the links to its thread and to its reply. */
function JobRow({ item, selfId, review = false }: { item: AssignmentListItem; selfId: string; review?: boolean }) {
	const draft = item.links.draft;
	return (
		<li className="jobs-item">
			<div className="jobs-item-head">
				<span className={`chip assignment-state assignment-state-${item.state}`}>{stateText(item.state)}</span>
				<span className="jobs-agent">{item.assignee.display_name}</span>
				<span className="kind kind-agent">agent</span>
				<span className="jobs-kind">Kickoff job on a {sourceText(item.source).toLowerCase()}</span>
				{item.assigned_by.principal_id !== selfId && (
					<span className="jobs-by">assigned by {item.assigned_by.display_name}</span>
				)}
				<time className="jobs-time" dateTime={item.updated_at}>
					{shortDate(item.updated_at)}
				</time>
			</div>
			{item.waiting_on && (
				<p className="jobs-waiting">{waitingText({ state: item.state, waiting_on: item.waiting_on }, selfId)}</p>
			)}
			{item.instructions && (
				<p className="jobs-instructions">
					<span className="assignment-quote-label">Instructions:</span>{" "}
					<span className="assignment-quote">{item.instructions}</span>
				</p>
			)}
			{item.result_note && (
				<p className="jobs-instructions">
					<span className="assignment-quote-label">Note:</span>{" "}
					<span className="assignment-quote">{item.result_note}</span>
				</p>
			)}
			<div className="jobs-actions">
				{review && draft && (
					<Link to={approvalsPath({ draftId: draft.draft_id })} className="button button-small button-primary">
						Review the reply
					</Link>
				)}
				{item.source.kind === "chat_thread" ? (
					<button type="button" className="button button-small" onClick={() => void openChatThread(item.source)}>
						Open the thread
					</button>
				) : (
					<Link to={threadTarget(item.source, selfId)} className="button button-small">
						Open the thread
					</Link>
				)}
			</div>
		</li>
	);
}
