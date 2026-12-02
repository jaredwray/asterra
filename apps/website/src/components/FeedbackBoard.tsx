"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type PublicPost, VOTER_STORAGE_KEY } from "../feedback/types.ts";
import { Button } from "./Button.tsx";
import styles from "./Feedback.module.css";
import { FeedbackPost } from "./FeedbackPost.tsx";
import { useTurnstile } from "./useTurnstile.ts";

type Kind = "all" | "bug" | "idea";
type Sort = "top" | "new";
type ListState = "loading" | "ready" | "error";

const KINDS: { value: Kind; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "idea", label: "Ideas" },
	{ value: "bug", label: "Bugs" },
];

const SORTS: { value: Sort; label: string }[] = [
	{ value: "top", label: "Top" },
	{ value: "new", label: "New" },
];

function readVoter(): string | null {
	try {
		return window.localStorage.getItem(VOTER_STORAGE_KEY);
	} catch {
		return null;
	}
}

function saveVoter(token: string | null): void {
	try {
		if (token) window.localStorage.setItem(VOTER_STORAGE_KEY, token);
		else window.localStorage.removeItem(VOTER_STORAGE_KEY);
	} catch {
		// Private windows can refuse storage. The vote still works for this page.
	}
}

function ArrowIcon({ up }: { up: boolean }) {
	return (
		<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
			<path
				d={up ? "M12 5l7 8h-4.5v6h-5v-6H5z" : "M12 19l-7-8h4.5V5h5v6H19z"}
				fill="currentColor"
				stroke="currentColor"
				strokeLinejoin="round"
				strokeWidth="1"
			/>
		</svg>
	);
}

/** The public list of approved feedback, with the votes. */
export function FeedbackBoard() {
	const [kind, setKind] = useState<Kind>("all");
	const [sort, setSort] = useState<Sort>("top");
	const [posts, setPosts] = useState<PublicPost[]>([]);
	const [state, setState] = useState<ListState>("loading");
	const [voting, setVoting] = useState(false);
	const [siteKey, setSiteKey] = useState<string | null>(null);
	const [voter, setVoter] = useState<string | null>(null);
	/** The vote that waits for the human check. */
	const [pending, setPending] = useState<{ postId: string; value: number } | null>(null);
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const widgetRef = useRef<HTMLDivElement>(null);
	/** True while the request of a voter token runs, so one check gives one request. */
	const asking = useRef(false);
	/** The number of the newest list request. The answer of an older request does not change the list. */
	const latest = useRef(0);
	const check = useTurnstile(widgetRef, siteKey, "feedback_voter", pending !== null);
	const { token: checkToken, reset: resetCheck } = check;

	useEffect(() => setVoter(readVoter()), []);

	const load = useCallback(async () => {
		const request = ++latest.current;
		setState("loading");
		const query = new URLSearchParams({ sort, ...(kind === "all" ? {} : { kind }) });
		const stored = readVoter();
		try {
			const response = await fetch(`/api/feedback/posts?${query.toString()}`, {
				headers: { Accept: "application/json", ...(stored ? { "X-Feedback-Voter": stored } : {}) },
			});
			if (!response.ok) throw new Error(String(response.status));
			const body = (await response.json()) as {
				voting: boolean;
				turnstile_site_key: string | null;
				posts: PublicPost[];
			};
			if (request !== latest.current) return;
			setPosts(body.posts);
			setVoting(body.voting);
			setSiteKey(body.turnstile_site_key);
			setState("ready");
		} catch {
			if (request === latest.current) setState("error");
		}
	}, [kind, sort]);

	useEffect(() => {
		void load();
	}, [load]);

	const sendVote = useCallback(async (postId: string, value: number, token: string) => {
		setBusy(postId);
		setMessage("");
		try {
			const response = await fetch("/api/feedback/vote", {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ post_id: postId, value, voter_token: token }),
			});
			if (response.status === 401) {
				// The token is not valid any more. Ask for the human check again.
				saveVoter(null);
				setVoter(null);
				setPending({ postId, value });
				return;
			}
			if (response.status === 429) {
				setMessage("Too many votes. Wait one minute and try again.");
				return;
			}
			if (!response.ok) {
				setMessage("The vote did not save. Load the page again and try again.");
				return;
			}
			const result = (await response.json()) as { up: number; down: number; my_vote: number };
			setPosts((list) =>
				list.map((post) =>
					post.id === postId ? { ...post, up: result.up, down: result.down, my_vote: result.my_vote } : post,
				),
			);
		} catch {
			setMessage("The vote did not save. Examine your connection and try again.");
		} finally {
			setBusy(null);
		}
	}, []);

	const onVote = (post: PublicPost, direction: 1 | -1) => {
		const value = post.my_vote === direction ? 0 : direction;
		if (!voter) {
			setPending({ postId: post.id, value });
			return;
		}
		void sendVote(post.id, value, voter);
	};

	// After the human check, the site gives a voter token, and the waiting vote goes.
	useEffect(() => {
		if (!pending || !checkToken || asking.current) return;
		asking.current = true;
		const reset = resetCheck;
		const run = async () => {
			try {
				const response = await fetch("/api/feedback/voter", {
					method: "POST",
					headers: { "Content-Type": "application/json", Accept: "application/json" },
					body: JSON.stringify({ turnstile_token: checkToken }),
				});
				if (!response.ok) {
					setMessage(
						response.status === 429 ? "Too many requests. Wait one minute." : "The check did not pass. Try again.",
					);
					reset();
					return;
				}
				const { voter_token: token } = (await response.json()) as { voter_token: string };
				saveVoter(token);
				setVoter(token);
				const vote = pending;
				setPending(null);
				await sendVote(vote.postId, vote.value, token);
			} catch {
				setMessage("The check did not complete. Try again.");
				reset();
			} finally {
				asking.current = false;
			}
		};
		void run();
	}, [pending, checkToken, resetCheck, sendVote]);

	return (
		<div className={styles.board}>
			<div className={styles.controls}>
				<fieldset className={styles.segmented}>
					<legend className="visually-hidden">Kind</legend>
					{KINDS.map((item) => (
						<label key={item.value} className={kind === item.value ? styles.selected : undefined}>
							<input
								type="radio"
								name="kind"
								value={item.value}
								checked={kind === item.value}
								onChange={() => setKind(item.value)}
							/>
							{item.label}
						</label>
					))}
				</fieldset>
				<fieldset className={styles.segmented}>
					<legend className="visually-hidden">Order</legend>
					{SORTS.map((item) => (
						<label key={item.value} className={sort === item.value ? styles.selected : undefined}>
							<input
								type="radio"
								name="sort"
								value={item.value}
								checked={sort === item.value}
								onChange={() => setSort(item.value)}
							/>
							{item.label}
						</label>
					))}
				</fieldset>
			</div>

			{pending ? (
				<div className={styles.check} role="dialog" aria-label="Human check before you vote">
					<p>Before your first vote, complete this check. It shows that you are a person.</p>
					<div ref={widgetRef} />
					{check.failed ? <p className={styles.error}>The check did not load. Load the page again.</p> : null}
					<Button variant="ghost" onClick={() => setPending(null)}>
						Cancel
					</Button>
				</div>
			) : null}

			<p className={styles.error} role="alert">
				{message}
			</p>

			{state === "loading" && posts.length === 0 ? <p className="muted">Loading the posts…</p> : null}
			{state === "error" ? (
				<p className={styles.error}>
					The posts did not load.{" "}
					<button type="button" className={styles.toggle} onClick={() => void load()}>
						Try again
					</button>
				</p>
			) : null}
			{state === "ready" && posts.length === 0 ? (
				<p className="muted">No posts yet. Send the first one with the Feedback button in Asterra.</p>
			) : null}

			<ol className={styles.list} aria-busy={state === "loading" || undefined}>
				{posts.map((post) => {
					const score = post.up - post.down;
					return (
						<li key={post.id}>
							<FeedbackPost
								post={post}
								aside={
									<div className={styles.votes}>
										<button
											type="button"
											className={styles.vote}
											aria-pressed={post.my_vote === 1}
											aria-label={`Vote up: ${post.title}`}
											disabled={!voting || busy === post.id}
											onClick={() => onVote(post, 1)}
										>
											<ArrowIcon up />
										</button>
										<span className={styles.score} title={`${post.up} up, ${post.down} down`}>
											<span className="visually-hidden">Score </span>
											{score}
										</span>
										<button
											type="button"
											className={styles.vote}
											aria-pressed={post.my_vote === -1}
											aria-label={`Vote down: ${post.title}`}
											disabled={!voting || busy === post.id}
											onClick={() => onVote(post, -1)}
										>
											<ArrowIcon up={false} />
										</button>
									</div>
								}
							/>
						</li>
					);
				})}
			</ol>
		</div>
	);
}
