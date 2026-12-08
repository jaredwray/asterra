import { type ReactNode, useId } from "react";

/** One section of the settings of a mailbox: a title and a card. */
export function Panel({ title, children }: { title: string; children: ReactNode }) {
	const headingId = useId();
	return (
		<section className="panel" aria-labelledby={headingId}>
			<h2 id={headingId} className="panel-title">
				{title}
			</h2>
			<div className="panel-card mailbox-settings-card">{children}</div>
		</section>
	);
}
