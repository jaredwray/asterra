import { type ReactNode, useEffect, useId, useState } from "react";
import { EVERYONE, type OpenKinds } from "./generalAccess.ts";
import { Icon, type IconName } from "./icons.tsx";
import { Select, type SelectOption } from "./Select.tsx";

interface AccessControlProps<T extends string> {
	/** What the access is for, for the names of the controls: the item, the shared drive, the mailbox or the room. */
	name: string;
	/** Who has access now. The value `organization` shows the level and the check boxes. */
	audience: T | "organization";
	options: readonly SelectOption<T | "organization">[];
	icon: IconName;
	/** What the choice means, in one or two sentences. */
	hint: string;
	/** What everyone can do, for example the control of a role. */
	level?: ReactNode;
	/** The accounts that the access of the organization is also open to. */
	open: OpenKinds;
	/** False shows the access as text. */
	canChange: boolean;
	busy: boolean;
	onAudience: (audience: T | "organization") => void;
	/** Changes the two check boxes. Without it, the control has no check boxes: a new room is for people at first. */
	onOpen?: (open: OpenKinds) => void;
}

/**
 * The general access: who can use a thing without a place in its list of members or shares. Each screen that opens a
 * thing to everyone in the organization uses this part, so the choices and the words are the same. A change applies
 * at once. The access is for people. The two check boxes also open it to agents and to service accounts.
 */
export function AccessControl<T extends string>({
	name,
	audience,
	options,
	icon,
	hint,
	level,
	open,
	canChange,
	busy,
	onAudience,
	onOpen,
}: AccessControlProps<T>) {
	const hintId = useId();
	// A check box shows the new choice at once. After the call, it shows the access that the server has.
	const [chosen, setChosen] = useState<OpenKinds | null>(null);
	useEffect(() => {
		if (!busy) setChosen(null);
	}, [busy]);
	const shown = chosen ?? open;
	const everyone = audience === "organization";
	const kinds = [
		{ key: "open_to_agents", label: "Agents also have this access" },
		{ key: "open_to_service_accounts", label: "Service accounts also have this access" },
	] as const;
	return (
		<div className="general-access">
			<span className="avatar" aria-hidden="true">
				<Icon name={icon} size={18} />
			</span>
			<div className="general-access-body">
				<div className="general-access-row">
					{canChange ? (
						<Select
							className="input general-access-audience"
							label={`General access to ${name}`}
							aria-describedby={hintId}
							value={audience}
							options={options}
							disabled={busy}
							onChange={onAudience}
						/>
					) : (
						<strong>{options.find((option) => option.value === audience)?.label ?? EVERYONE}</strong>
					)}
					{level}
				</div>
				<p id={hintId} className="general-access-hint">
					{hint}
				</p>
				{everyone &&
					onOpen &&
					kinds.map(({ key, label }) =>
						canChange ? (
							<label key={key} className="general-access-kind">
								<input
									type="checkbox"
									className="checkbox"
									checked={shown[key]}
									disabled={busy}
									onChange={(event) => {
										const next = { ...open, [key]: event.target.checked };
										setChosen(next);
										onOpen(next);
									}}
								/>
								{label}
							</label>
						) : (
							open[key] && (
								<p key={key} className="general-access-hint">
									{label}.
								</p>
							)
						),
					)}
			</div>
		</div>
	);
}
