import { COST_COLUMNS, COST_NOTES, COST_ROWS } from "../content/cost.ts";
import styles from "./CostTable.module.css";

/** The price comparison. Below 640 px, each row becomes a card with the column name before each value. */
export function CostTable({ title }: { title: string }) {
	return (
		<div className={styles.wrap} data-reveal>
			<table className={styles.table}>
				<caption className={styles.caption}>{title}</caption>
				<thead>
					<tr>
						<td />
						{COST_COLUMNS.map((column) => (
							<th key={column} scope="col">
								<span className={styles.vendor}>For a year</span>
								{column}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{COST_ROWS.map((row) => (
						<tr key={row.label} className={row.ours ? styles.ours : undefined}>
							<th scope="row">{row.label}</th>
							{row.values.map((value, index) => (
								<td key={COST_COLUMNS[index]} data-label={COST_COLUMNS[index]}>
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
