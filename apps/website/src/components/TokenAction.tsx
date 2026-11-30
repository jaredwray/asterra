"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "./Button.tsx";
import styles from "./TokenAction.module.css";

type Kind = "confirm" | "unsubscribe";
type State = "loading" | "ready" | "working" | "done" | "invalid" | "expired" | "error";

const COPY: Record<Kind, { button: string; text: string; done: string }> = {
	confirm: {
		text: "Select the button to get product updates from Asterra.",
		button: "Confirm",
		done: "Your address is confirmed. Thank you.",
	},
	unsubscribe: {
		text: "Select the button to remove your address.",
		button: "Remove my address",
		done: "Your address is removed. We will not send you more mail.",
	},
};

const RESULT: Partial<Record<State, string>> = {
	invalid: "This link is not correct. Subscribe again from the home page.",
	expired: "This link is too old. Subscribe again from the home page.",
	error: "The newsletter is not available now. Try again later.",
};

/**
 * The page of a link in the newsletter mail. The link opens this page, and only the button changes the state.
 * Mail scanners open links, so a link alone must not confirm or remove an address.
 */
export function TokenAction({ kind }: { kind: Kind }) {
	const [state, setState] = useState<State>("loading");
	const params = useRef<Record<string, string>>({});
	const resultRef = useRef<HTMLParagraphElement>(null);
	const copy = COPY[kind];

	useEffect(() => {
		const query = new URLSearchParams(window.location.search);
		const id = query.get("id");
		const token = query.get("t");
		const exp = query.get("exp");
		if (!id || !token || (kind === "confirm" && !exp)) {
			setState("invalid");
			return;
		}
		params.current = kind === "confirm" ? { id, token, exp: exp ?? "" } : { id, token };
		setState("ready");
	}, [kind]);

	useEffect(() => {
		if (state === "done" || state === "invalid" || state === "expired" || state === "error") resultRef.current?.focus();
	}, [state]);

	const submit = async () => {
		setState("working");
		try {
			const response = await fetch(`/api/newsletter/${kind}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify(params.current),
			});
			if (response.ok) setState("done");
			else if (response.status === 410) setState("expired");
			else if (response.status === 400) setState("invalid");
			else setState("error");
		} catch {
			setState("error");
		}
	};

	const result = state === "done" ? copy.done : RESULT[state];
	return (
		<div className={styles.box}>
			{state === "ready" || state === "working" || state === "loading" ? (
				<>
					<p className="lead">{copy.text}</p>
					<Button size="lg" busy={state === "working"} disabled={state === "loading"} onClick={submit}>
						{copy.button}
					</Button>
				</>
			) : (
				<>
					<p ref={resultRef} className={styles.result} role="status" tabIndex={-1}>
						{result}
					</p>
					<Link className="arrow-link" href="/">
						<span>Go to the home page</span>
					</Link>
				</>
			)}
		</div>
	);
}
