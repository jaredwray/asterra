"use client";

import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { TURNSTILE_ORIGIN } from "../lib/security-headers.ts";
import { HONEYPOT_FIELD } from "../newsletter/validate.ts";
import { Button } from "./Button.tsx";
import styles from "./NewsletterForm.module.css";

type State = "idle" | "submitting" | "success" | "invalid" | "rate_limited" | "challenge_failed" | "unavailable";

const MESSAGES: Partial<Record<State, string>> = {
	invalid: "Enter a full email address, for example name@example.com.",
	rate_limited: "Too many requests. Try again in a minute.",
	challenge_failed: "The check did not pass. Try again.",
	unavailable: "The newsletter is not available now. Try again later.",
};

type Turnstile = {
	render: (container: HTMLElement, options: Record<string, unknown>) => string;
	reset: (widgetId: string) => void;
};

declare global {
	interface Window {
		turnstile?: Turnstile;
	}
}

/** Loads the Turnstile script one time. The page makes no request to Cloudflare before the reader uses the form. */
function loadTurnstile(): Promise<Turnstile> {
	if (window.turnstile) return Promise.resolve(window.turnstile);
	return new Promise((resolve, reject) => {
		const script = document.createElement("script");
		script.src = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;
		script.async = true;
		script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile")));
		script.onerror = () => reject(new Error("turnstile"));
		document.head.appendChild(script);
	});
}

/** The signup form. It posts to /api/newsletter/subscribe and shows each result in words. */
export function NewsletterForm() {
	const inputId = useId();
	const messageId = useId();
	const [state, setState] = useState<State>("idle");
	const [email, setEmail] = useState("");
	const [siteKey, setSiteKey] = useState<string | null>(null);
	const configLoaded = useRef(false);
	const widgetRef = useRef<HTMLDivElement>(null);
	const widgetId = useRef<string | null>(null);
	const token = useRef<string>("");
	const successRef = useRef<HTMLParagraphElement>(null);

	// The configuration loads at the first focus of the field, not with the page.
	const prepare = async () => {
		if (configLoaded.current) return;
		configLoaded.current = true;
		try {
			const response = await fetch("/api/newsletter/config", { headers: { Accept: "application/json" } });
			if (!response.ok) return;
			const config = (await response.json()) as { turnstile_site_key: string | null };
			setSiteKey(config.turnstile_site_key);
		} catch {
			// The form works without Turnstile. The server says if it needs a token.
		}
	};

	useEffect(() => {
		if (!siteKey || !widgetRef.current || widgetId.current) return;
		let cancelled = false;
		loadTurnstile()
			.then((turnstile) => {
				if (cancelled || !widgetRef.current) return;
				widgetId.current = turnstile.render(widgetRef.current, {
					sitekey: siteKey,
					callback: (value: string) => {
						token.current = value;
					},
					"expired-callback": () => {
						token.current = "";
					},
				});
			})
			.catch(() => {
				// The script did not load. The submit then fails with challenge_failed and tells the reader.
			});
		return () => {
			cancelled = true;
		};
	}, [siteKey]);

	useEffect(() => {
		if (state === "success") successRef.current?.focus();
	}, [state]);

	const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		if (!form.checkValidity()) {
			setState("invalid");
			return;
		}
		setState("submitting");
		const trap = (form.elements.namedItem(HONEYPOT_FIELD) as HTMLInputElement | null)?.value ?? "";
		try {
			const response = await fetch("/api/newsletter/subscribe", {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({
					email,
					[HONEYPOT_FIELD]: trap,
					...(token.current ? { turnstile_token: token.current } : {}),
				}),
			});
			if (response.ok) {
				setState("success");
				return;
			}
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			if (body.error === "invalid_email") setState("invalid");
			else if (response.status === 429) setState("rate_limited");
			else if (body.error === "challenge_failed") {
				setState("challenge_failed");
				token.current = "";
				if (widgetId.current) window.turnstile?.reset(widgetId.current);
			} else setState("unavailable");
		} catch {
			setState("unavailable");
		}
	};

	if (state === "success") {
		return (
			<p ref={successRef} className={styles.success} role="status" tabIndex={-1}>
				Look in your inbox. We sent you a link to confirm your address.
			</p>
		);
	}

	const message = MESSAGES[state];
	const invalid = state === "invalid";
	return (
		<form className={styles.form} onSubmit={onSubmit} noValidate>
			<div className={styles.row}>
				<label className="visually-hidden" htmlFor={inputId}>
					Email address
				</label>
				<input
					id={inputId}
					className={styles.input}
					type="email"
					name="email"
					autoComplete="email"
					placeholder="Email address"
					required
					maxLength={254}
					value={email}
					readOnly={state === "submitting"}
					aria-invalid={invalid || undefined}
					aria-describedby={message ? messageId : undefined}
					onFocus={prepare}
					onChange={(event) => {
						setEmail(event.target.value);
						if (state !== "idle" && state !== "submitting") setState("idle");
					}}
				/>
				<Button type="submit" busy={state === "submitting"}>
					{state === "submitting" ? "One moment…" : "Subscribe"}
				</Button>
			</div>
			{/* The honeypot. People do not see it, and assistive technology skips it. */}
			<input
				className={styles.honeypot}
				type="text"
				name={HONEYPOT_FIELD}
				tabIndex={-1}
				autoComplete="off"
				aria-hidden="true"
			/>
			{siteKey ? <div ref={widgetRef} className={styles.widget} /> : null}
			<p id={messageId} className={styles.message} role="alert">
				{message ?? ""}
			</p>
			<noscript>
				<p className={styles.message}>Turn on JavaScript to subscribe.</p>
			</noscript>
		</form>
	);
}
