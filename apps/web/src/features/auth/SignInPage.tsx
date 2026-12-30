import { EmailAddress, type SignInResult, TOTP_DIGITS } from "@asterra/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { setPageTitle } from "../../lib/pageTitle.ts";
import { getPasskeyAnswer, passkeysAvailable } from "../../lib/passkeys.ts";
import { BrandMark } from "../../shell/BrandMark.tsx";
import { NativeWorkspacesLink } from "../../shell/NativeWorkspacesLink.tsx";
import { createPasskeySession, createSession, signInErrorMessage } from "./auth.ts";

interface SignInPageProps {
	/** True when an earlier session ended, for example when it expired. */
	expired: boolean;
	onSignedIn: () => void;
}

/**
 * Sign-in with the Asterra address and the password. When the person has two-step verification, a
 * second step comes after the password: the passkey of the person, or the code from the authenticator app. A person
 * with a passkey gets the passkey first, with a link to the code. The page sends the password again with the answer.
 * The password stays in memory only for this page. A passkey also signs in with no address, no password and no code.
 */
export function SignInPage({ expired, onSignedIn }: SignInPageProps) {
	const [step, setStep] = useState<"password" | "passkey" | "totp">("password");
	/** The person can use a passkey for the second step, in this browser. */
	const [offersPasskey, setOffersPasskey] = useState(false);
	/** The dialog of the browser is open for the second step. The person can close it and select the code. */
	const [waiting, setWaiting] = useState(false);
	const passkeyRequest = useRef<AbortController | null>(null);
	const [address, setAddress] = useState("");
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const addressRef = useRef<HTMLInputElement>(null);
	const passwordRef = useRef<HTMLInputElement>(null);
	const codeRef = useRef<HTMLInputElement>(null);
	const passkeyRef = useRef<HTMLButtonElement>(null);
	const passkeyTextRef = useRef<HTMLParagraphElement>(null);
	const ids = { address: useId(), password: useId(), code: useId(), codeHint: useId() };
	// A field gets the focus after the render that enables it again, or the browser ignores the focus.
	const [focusRequest, setFocusRequest] = useState<{ field: "address" | "password" | "code" | "passkey" } | null>(null);

	useEffect(() => {
		if (!focusRequest || busy) return;
		({ address: addressRef, password: passwordRef, code: codeRef, passkey: passkeyRef })[
			focusRequest.field
		].current?.focus();
		setFocusRequest(null);
	}, [focusRequest, busy]);

	// The host of the instance, in the title and under the heading. A person, and a scanner that looks for
	// phishing, can then compare the name on the page with the address of the page.
	const host = window.location.host;

	useEffect(() => {
		setPageTitle(`Sign in – ${host} – Asterra`);
	}, [host]);

	useEffect(() => {
		// The button of the passkey step is off while the browser waits, so the text of the step gets the focus.
		({ password: addressRef, passkey: passkeyTextRef, totp: codeRef })[step].current?.focus();
	}, [step]);

	// A sign-in page that goes away leaves no open dialog of the browser.
	useEffect(() => () => passkeyRequest.current?.abort(), []);

	async function submitPassword(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!EmailAddress.safeParse(address).success) {
			setError("Enter your Asterra address, such as ada@example.com.");
			setFocusRequest({ field: "address" });
			return;
		}
		if (!password) {
			setError("Enter your password.");
			setFocusRequest({ field: "password" });
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await startSecondStep(await createSession({ address: address.trim(), password }));
		} catch (caught) {
			setError(signInErrorMessage(caught));
			setBusy(false);
			setFocusRequest({ field: "password" });
		}
	}

	/** After a correct password: the app opens, or the second step starts with the passkey of the person or the code. */
	async function startSecondStep({ status, passkey }: SignInResult) {
		if (status === "signed_in") return onSignedIn();
		setCode("");
		if (!passkey || !passkeysAvailable()) {
			setOffersPasskey(false);
			setStep("totp");
			setBusy(false);
			return;
		}
		setOffersPasskey(true);
		setStep("passkey");
		const request = new AbortController();
		passkeyRequest.current = request;
		setWaiting(true);
		try {
			const answer = await getPasskeyAnswer(passkey, {
				credentialIds: passkey.credential_ids,
				signal: request.signal,
			});
			// The person selected the code or a different account while the dialog was open.
			if (request.signal.aborted) return;
			setWaiting(false);
			if (answer) {
				const result = await createSession({ address: address.trim(), password, passkey: answer });
				if (result.status === "signed_in") return onSignedIn();
			}
			setError("No passkey or security key was used. Try again, or use a code from your authenticator app.");
		} catch (caught) {
			if (request.signal.aborted) return;
			setWaiting(false);
			setError(signInErrorMessage(caught));
		}
		setBusy(false);
		setFocusRequest({ field: "passkey" });
	}

	/** Starts the second step with the passkey again. Each challenge works one time, so the server gives a new one. */
	async function retryPasskey() {
		setBusy(true);
		setError(null);
		try {
			await startSecondStep(await createSession({ address: address.trim(), password }));
		} catch (caught) {
			setError(signInErrorMessage(caught));
			setBusy(false);
			setFocusRequest({ field: step === "totp" ? "code" : "passkey" });
		}
	}

	/** Closes the dialog of the browser, if it is open. */
	function stopPasskey() {
		passkeyRequest.current?.abort();
		setWaiting(false);
		setBusy(false);
		setError(null);
	}

	function showCode() {
		stopPasskey();
		setStep("totp");
	}

	async function submitCode(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const digits = code.replace(/[\s-]/g, "");
		if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(digits)) {
			setError(`Enter the ${TOTP_DIGITS} digits from your authenticator app.`);
			setFocusRequest({ field: "code" });
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const { status } = await createSession({ address: address.trim(), password, totp_code: digits });
			if (status === "signed_in") return onSignedIn();
			setError("Enter the code from your authenticator app.");
			setBusy(false);
		} catch (caught) {
			setError(signInErrorMessage(caught));
			setBusy(false);
			setFocusRequest({ field: "code" });
		}
	}

	async function submitPasskey() {
		setBusy(true);
		setError(null);
		try {
			if (await createPasskeySession()) return onSignedIn();
			setError("No passkey or security key was used. Try again, or use your address and your password.");
		} catch (caught) {
			setError(signInErrorMessage(caught));
		}
		setBusy(false);
	}

	function startAgain() {
		stopPasskey();
		setCode("");
		setPassword("");
		setStep("password");
	}

	const feedback = (
		<div aria-live="assertive">
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</div>
	);

	return (
		<main className="auth">
			<div className="auth-card">
				<header className="auth-heading">
					<div className="auth-logo">
						<BrandMark />
					</div>
					<h1 className="auth-title">Sign in</h1>
					<p className="auth-host">{host}</p>
					{step === "password" ? (
						<p className="auth-subtitle">Use your Asterra address and your password.</p>
					) : step === "passkey" ? (
						<p ref={passkeyTextRef} className="auth-subtitle" tabIndex={-1}>
							Two-step verification is on for <strong>{address.trim()}</strong>. Use your passkey or your security key.
						</p>
					) : (
						<p className="auth-subtitle">
							Two-step verification is on for <strong>{address.trim()}</strong>. Open your authenticator app and enter
							the code for Asterra.
						</p>
					)}
				</header>
				{step === "password" ? (
					<form className="auth-form" onSubmit={submitPassword} noValidate>
						{expired && <p className="notice">Your session ended. Sign in again to continue.</p>}
						<div className="field">
							<label htmlFor={ids.address} className="field-label">
								Address
							</label>
							<input
								ref={addressRef}
								id={ids.address}
								className="input"
								type="email"
								name="username"
								autoComplete="username"
								spellCheck={false}
								placeholder="ada@example.com"
								value={address}
								onChange={(event) => setAddress(event.target.value)}
								aria-invalid={error ? true : undefined}
								disabled={busy}
							/>
						</div>
						<div className="field">
							<label htmlFor={ids.password} className="field-label">
								Password
							</label>
							<input
								ref={passwordRef}
								id={ids.password}
								className="input"
								type="password"
								name="password"
								autoComplete="current-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								aria-invalid={error ? true : undefined}
								disabled={busy}
							/>
						</div>
						{feedback}
						<button type="submit" className="button button-primary button-block" disabled={busy}>
							{busy ? "Signing in…" : "Sign in"}
						</button>
						{passkeysAvailable() && (
							<button
								type="button"
								className="button button-block"
								onClick={() => void submitPasskey()}
								disabled={busy}
							>
								Sign in with a passkey or security key
							</button>
						)}
						<p className="auth-help">
							Forgot your password? Ask an admin to set a new one. The owner can set it with an own API token that has
							every scope.
						</p>
					</form>
				) : step === "passkey" ? (
					<div className="auth-form">
						{feedback}
						<button
							ref={passkeyRef}
							type="button"
							className="button button-primary button-block"
							onClick={() => void retryPasskey()}
							disabled={busy}
						>
							{waiting ? "Waiting for your passkey…" : busy ? "Signing in…" : "Use your passkey or security key"}
						</button>
						<div className="auth-links">
							<button type="button" className="link-button" onClick={showCode} disabled={busy && !waiting}>
								Use a code from your authenticator app
							</button>
							<button type="button" className="link-button" onClick={startAgain} disabled={busy && !waiting}>
								Use a different account
							</button>
						</div>
					</div>
				) : (
					<form className="auth-form" onSubmit={submitCode} noValidate>
						<div className="field">
							<label htmlFor={ids.code} className="field-label">
								Code
							</label>
							<input
								ref={codeRef}
								id={ids.code}
								className="input input-mono"
								type="text"
								name="totp"
								inputMode="numeric"
								autoComplete="one-time-code"
								spellCheck={false}
								maxLength={TOTP_DIGITS + 4}
								placeholder={"0".repeat(TOTP_DIGITS)}
								value={code}
								onChange={(event) => setCode(event.target.value)}
								aria-describedby={ids.codeHint}
								aria-invalid={error ? true : undefined}
								disabled={busy}
							/>
							<p id={ids.codeHint} className="field-hint">
								The {TOTP_DIGITS} digits in the app. A code works one time. If a code fails, wait for the next code.
							</p>
						</div>
						{feedback}
						<button type="submit" className="button button-primary button-block" disabled={busy}>
							{busy ? "Signing in…" : "Verify"}
						</button>
						<div className="auth-links">
							{offersPasskey && (
								<button type="button" className="link-button" onClick={() => void retryPasskey()} disabled={busy}>
									Use your passkey or security key
								</button>
							)}
							<button type="button" className="link-button" onClick={startAgain} disabled={busy}>
								Use a different account
							</button>
						</div>
					</form>
				)}
			</div>
			<NativeWorkspacesLink />
		</main>
	);
}
