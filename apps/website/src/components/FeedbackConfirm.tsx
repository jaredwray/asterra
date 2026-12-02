"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { PublicPost } from "../feedback/types.ts";
import { Button } from "./Button.tsx";
import styles from "./Feedback.module.css";
import { FeedbackPost } from "./FeedbackPost.tsx";
import { useTurnstile } from "./useTurnstile.ts";

type State =
	| "loading"
	| "unconfirmed"
	| "sending"
	| "review"
	| "published"
	| "invalid"
	| "expired"
	| "challenge_failed"
	| "error";

const RESULT: Partial<Record<State, string>> = {
	review:
		"Thank you. A maintainer reads your post. After approval, it shows on the feedback page, where people vote on it.",
	published: "Your post is on the feedback page.",
	invalid: "This link is not correct. Send the report again from Asterra.",
	expired: "This link is too old. Send the report again from Asterra.",
	error: "Feedback is not available now. Try again later.",
};

/**
 * The page of the link that Asterra gives after a person sends a report. The person reads the post, completes
 * the human check, and sends the post for review.
 */
export function FeedbackConfirm() {
	const [state, setState] = useState<State>("loading");
	const [post, setPost] = useState<PublicPost | null>(null);
	const [siteKey, setSiteKey] = useState<string | null>(null);
	const link = useRef<Record<string, string>>({});
	const widgetRef = useRef<HTMLDivElement>(null);
	const resultRef = useRef<HTMLParagraphElement>(null);
	const waiting = state === "unconfirmed" || state === "challenge_failed" || state === "sending";
	const check = useTurnstile(widgetRef, siteKey, "feedback_confirm", waiting);

	useEffect(() => {
		const query = new URLSearchParams(window.location.search);
		const id = query.get("id");
		const exp = query.get("exp");
		const t = query.get("t");
		if (!id || !exp || !t) {
			setState("invalid");
			return;
		}
		link.current = { id, exp, t };
		const run = async () => {
			try {
				const [config, preview] = await Promise.all([
					fetch("/api/feedback/config", { headers: { Accept: "application/json" } }),
					fetch("/api/feedback/preview", {
						method: "POST",
						headers: { "Content-Type": "application/json", Accept: "application/json" },
						body: JSON.stringify(link.current),
					}),
				]);
				if (preview.status === 410) return setState("expired");
				if (preview.status === 400) return setState("invalid");
				if (!preview.ok || !config.ok) return setState("error");
				const { turnstile_site_key: key } = (await config.json()) as { turnstile_site_key: string | null };
				const body = (await preview.json()) as { status: State; post: PublicPost };
				setSiteKey(key);
				setPost(body.post);
				setState(body.status);
			} catch {
				setState("error");
			}
		};
		void run();
	}, []);

	useEffect(() => {
		if (RESULT[state] && state !== "loading") resultRef.current?.focus();
	}, [state]);

	const submit = async () => {
		setState("sending");
		try {
			const response = await fetch("/api/feedback/confirm", {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ ...link.current, turnstile_token: check.token }),
			});
			if (response.ok) {
				const body = (await response.json()) as { status: State };
				setState(body.status);
				return;
			}
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			if (body.error === "challenge_failed") {
				check.reset();
				setState("challenge_failed");
			} else if (response.status === 410) setState("expired");
			else if (response.status === 400) setState("invalid");
			else setState("error");
		} catch {
			setState("error");
		}
	};

	const result = RESULT[state];
	return (
		<div className={styles.confirm}>
			{post ? <FeedbackPost post={post} /> : null}
			{state === "loading" ? <p className="muted">Loading the post…</p> : null}
			{waiting ? (
				<div className={styles.check}>
					<p>
						Read the post. When you send it, a maintainer reads it before it is public. Then each person on the internet
						can read it and vote on it.
					</p>
					<div ref={widgetRef} />
					{check.failed ? <p className={styles.error}>The check did not load. Load the page again.</p> : null}
					<p className={styles.error} role="alert">
						{state === "challenge_failed" ? "The check did not pass. Try again." : ""}
					</p>
					<Button size="lg" busy={state === "sending"} disabled={!check.token} onClick={submit}>
						Send for review
					</Button>
				</div>
			) : null}
			{result ? (
				<>
					<p ref={resultRef} className={styles.result} role="status" tabIndex={-1}>
						{result}
					</p>
					<Link className="arrow-link" href="/feedback">
						<span>Go to the feedback page</span>
					</Link>
				</>
			) : null}
		</div>
	);
}
