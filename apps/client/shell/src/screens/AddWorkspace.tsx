import { useState } from "react";
import { go } from "../App.tsx";
import { errorText, type HostCheck, type Native, NICKNAME_HINT } from "../native.ts";

/**
 * Adds a workspace in two steps. The Rust core checks the host (`GET /.well-known/asterra`), then the person
 * confirms the hostname. A host that moved to a different hostname needs an explicit confirmation of the new one.
 */
export function AddWorkspace({ native }: { native: Native }) {
	const [host, setHost] = useState("");
	const [nickname, setNickname] = useState("");
	const [check, setCheck] = useState<HostCheck | null>(null);
	const [confirmed, setConfirmed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function run(work: () => Promise<void>) {
		setBusy(true);
		setError("");
		try {
			await work();
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section aria-labelledby="add-title">
			<h2 id="add-title">Add a workspace</h2>
			{check === null ? (
				<form
					className="form"
					onSubmit={(event) => {
						event.preventDefault();
						void run(async () => setCheck(await native.workspaceCheck(host)));
					}}
				>
					<label>
						Hostname
						<input
							className="input"
							value={host}
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							inputMode="url"
							placeholder="work.example.com"
							required
							disabled={busy}
							aria-describedby="host-hint"
							onChange={(event) => setHost(event.target.value)}
						/>
					</label>
					<p id="host-hint" className="hint">
						The app connects only with https, and it checks that the host is an Asterra workspace.
					</p>
					{error && (
						<p className="error" role="alert">
							{error}
						</p>
					)}
					<div className="actions">
						<button type="submit" className="button button-primary" disabled={busy || host.trim() === ""}>
							{busy ? "Checking…" : "Continue"}
						</button>
						<a className="button" href="#/">
							Cancel
						</a>
					</div>
				</form>
			) : (
				<form
					className="form"
					onSubmit={(event) => {
						event.preventDefault();
						void run(async () => {
							const added = await native.workspaceAdd(
								check.token,
								check.needs_confirm ? check.final_host : null,
								nickname.trim() === "" ? null : nickname.trim(),
							);
							go("list");
							await native.workspaceOpen(added.id);
						});
					}}
				>
					<p>
						<strong>{check.final_host}</strong> is an Asterra workspace.
					</p>
					{check.needs_confirm && (
						<div className="warning" role="note">
							<p>
								You entered {check.typed_host}, but that host sends the app to {check.final_host}. Add{" "}
								{check.final_host} only if you trust it.
							</p>
							<label className="check">
								<input
									type="checkbox"
									checked={confirmed}
									disabled={busy}
									onChange={(event) => setConfirmed(event.target.checked)}
								/>{" "}
								I trust {check.final_host}
							</label>
						</div>
					)}
					<label>
						Nickname (optional)
						<input
							className="input"
							value={nickname}
							maxLength={40}
							disabled={busy}
							aria-describedby="nickname-hint"
							onChange={(event) => setNickname(event.target.value)}
						/>
					</label>
					<p id="nickname-hint" className="hint">
						{NICKNAME_HINT}
					</p>
					{error && (
						<p className="error" role="alert">
							{error}
						</p>
					)}
					<div className="actions">
						<button
							type="submit"
							className="button button-primary"
							disabled={busy || (check.needs_confirm && !confirmed)}
						>
							{busy ? "Adding…" : "Add workspace"}
						</button>
						<button
							type="button"
							className="button"
							disabled={busy}
							onClick={() => {
								setCheck(null);
								setConfirmed(false);
								setError("");
							}}
						>
							Back
						</button>
					</div>
				</form>
			)}
		</section>
	);
}
