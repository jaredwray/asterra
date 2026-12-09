import { useEffect, useState } from "react";
import { errorText, type Native, NICKNAME_HINT, type WorkspaceView } from "../native.ts";

/** The saved workspaces: open, rename, move and remove. */
export function WorkspaceList({ native }: { native: Native }) {
	const [workspaces, setWorkspaces] = useState<WorkspaceView[] | null>(null);
	const [error, setError] = useState("");
	const [renaming, setRenaming] = useState<string | null>(null);
	const [removing, setRemoving] = useState<WorkspaceView | null>(null);

	useEffect(() => {
		let stopped = false;
		void native.workspacesList().then(
			(list) => {
				if (!stopped) setWorkspaces(list);
			},
			(reason) => {
				if (!stopped) setError(errorText(reason));
			},
		);
		return () => {
			stopped = true;
		};
	}, [native]);

	async function run(work: () => Promise<void>) {
		setError("");
		try {
			await work();
		} catch (reason) {
			setError(errorText(reason));
		}
	}

	function move(index: number, by: -1 | 1) {
		if (!workspaces) return;
		const ids = workspaces.map((workspace) => workspace.id);
		const [id] = ids.splice(index, 1);
		if (id === undefined) return;
		ids.splice(index + by, 0, id);
		void run(async () => setWorkspaces(await native.workspacesReorder(ids)));
	}

	return (
		<section aria-labelledby="workspaces-title">
			<div className="section-heading">
				<h2 id="workspaces-title">Workspaces</h2>
				<a className="button button-primary" href="#/add">
					Add workspace
				</a>
			</div>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			{workspaces?.length === 0 && (
				<p className="empty">
					No workspaces yet. Add the hostname of your Asterra workspace, for example work.example.com.
				</p>
			)}
			{workspaces && workspaces.length > 0 && (
				<ul className="workspace-list">
					{workspaces.map((workspace, index) => (
						<li key={workspace.id} className="workspace">
							{renaming === workspace.id ? (
								<RenameForm
									workspace={workspace}
									onCancel={() => setRenaming(null)}
									onSave={(nickname) =>
										run(async () => {
											const renamed = await native.workspaceRename(workspace.id, nickname);
											setWorkspaces((list) => list?.map((item) => (item.id === renamed.id ? renamed : item)) ?? null);
											setRenaming(null);
										})
									}
								/>
							) : (
								<>
									<button
										type="button"
										className="workspace-open"
										onClick={() => void run(() => native.workspaceOpen(workspace.id))}
									>
										<span className="workspace-name">{workspace.display_name}</span>
										{workspace.nickname && <span className="hint">{workspace.host}</span>}
									</button>
									<div className="workspace-actions">
										<button
											type="button"
											className="button"
											aria-label={`Move ${workspace.display_name} up`}
											disabled={index === 0}
											onClick={() => move(index, -1)}
										>
											Up
										</button>
										<button
											type="button"
											className="button"
											aria-label={`Move ${workspace.display_name} down`}
											disabled={index === workspaces.length - 1}
											onClick={() => move(index, 1)}
										>
											Down
										</button>
										<button
											type="button"
											className="button"
											aria-label={`Rename ${workspace.display_name}`}
											onClick={() => setRenaming(workspace.id)}
										>
											Rename
										</button>
										<button
											type="button"
											className="button button-danger"
											aria-label={`Remove ${workspace.display_name}`}
											onClick={() => setRemoving(workspace)}
										>
											Remove
										</button>
									</div>
								</>
							)}
						</li>
					))}
				</ul>
			)}
			{removing && (
				<div className="confirm" role="alertdialog" aria-labelledby="remove-title" aria-describedby="remove-text">
					<h3 id="remove-title">Remove {removing.display_name}?</h3>
					<p id="remove-text">
						The app closes its window and deletes its cookies and its local data on this device. The workspace and your
						account on the server do not change.
					</p>
					<div className="actions">
						<button
							type="button"
							className="button button-danger"
							onClick={() =>
								void run(async () => {
									await native.workspaceRemove(removing.id);
									setWorkspaces((list) => list?.filter((item) => item.id !== removing.id) ?? null);
									setRemoving(null);
								})
							}
						>
							Remove
						</button>
						<button type="button" className="button" onClick={() => setRemoving(null)}>
							Cancel
						</button>
					</div>
				</div>
			)}
		</section>
	);
}

function RenameForm({
	workspace,
	onSave,
	onCancel,
}: {
	workspace: WorkspaceView;
	onSave(nickname: string | null): Promise<void>;
	onCancel(): void;
}) {
	const [value, setValue] = useState(workspace.nickname ?? "");
	const [busy, setBusy] = useState(false);
	return (
		<form
			className="rename"
			onSubmit={async (event) => {
				event.preventDefault();
				setBusy(true);
				await onSave(value.trim() === "" ? null : value.trim());
				setBusy(false);
			}}
		>
			<label>
				Nickname for {workspace.host}
				<input
					className="input"
					value={value}
					maxLength={40}
					disabled={busy}
					aria-describedby={`nickname-hint-${workspace.id}`}
					onChange={(event) => setValue(event.target.value)}
				/>
			</label>
			<p id={`nickname-hint-${workspace.id}`} className="hint">
				{NICKNAME_HINT}
			</p>
			<button type="submit" className="button button-primary" disabled={busy}>
				Save
			</button>
			<button type="button" className="button" onClick={onCancel}>
				Cancel
			</button>
		</form>
	);
}
