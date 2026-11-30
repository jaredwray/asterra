import { COST_COLUMNS, COST_NOTES, COST_ROWS } from "../content/cost.ts";
import styles from "./CostTable.module.css";

/** The price comparison. Below 640 px, each row becomes a card with the column name before each value. */
export function CostTable() {
	return (
		<div className={styles.wrap} data-reveal>
			<table className={styles.table}>
				<caption className="visually-hidden">The price for a year: Google Workspace plans and Asterra</caption>
				<thead>
					<tr>
						<td />
						{COST_COLUMNS.map((column, index) => (
							<th key={column} scope="col" className={index === COST_COLUMNS.length - 1 ? styles.ours : undefined}>
								{index < COST_COLUMNS.length - 1 ? <span className={styles.vendor}>Google Workspace</span> : null}
								{column}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{COST_ROWS.map((row) => (
						<tr key={row.label}>
							<th scope="row">{row.label}</th>
							{row.values.map((value, index) => (
								<td
									key={COST_COLUMNS[index]}
									data-label={COST_COLUMNS[index]}
									className={index === row.values.length - 1 ? styles.ours : undefined}
								>
									{value}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
			<ul className={styles.notes}>
				{COST_NOTES.map((note) => (
					<li key={note}>{note}</li>
				))}
			</ul>
		</div>
	);
}
