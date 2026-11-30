import { COST_HEADLINE, COST_NOTES, COST_TEAMS } from "../content/cost.ts";
import { cents, estimate, STANDARD_USER_TEXT } from "../content/estimate.ts";
import styles from "./CostEstimate.module.css";

/** The headline number of the cost section: the estimate for a small team against the price for each seat. */
export function CostHeadline() {
	return (
		<div className={styles.headline} data-reveal>
			<p className={styles.value}>{COST_HEADLINE.value}</p>
			<div className={styles.headlineText}>
				<p className={styles.label}>{COST_HEADLINE.label}</p>
				<p className={styles.compare}>{COST_HEADLINE.compare}</p>
			</div>
		</div>
	);
}

type CostEstimateProps = { title: string; standardUserTitle: string; includedLine: string };

/**
 * The estimate in full: the use of a standard user, and each line of the Cloudflare price for each team size. A
 * line that stays in the included amounts is not shown.
 */
export function CostEstimate({ title, standardUserTitle, includedLine }: CostEstimateProps) {
	return (
		<div className={styles.panel} data-reveal>
			<div className={styles.user}>
				<h3 className={styles.panelTitle}>{standardUserTitle}</h3>
				<ul className={styles.userList}>
					{STANDARD_USER_TEXT.map((item) => (
						<li key={item}>{item}</li>
					))}
				</ul>
			</div>
			<div className={styles.breakdown}>
				<h3 className={styles.panelTitle}>{title}</h3>
				<div className={styles.teams}>
					{COST_TEAMS.map((people) => {
						const result = estimate(people);
						return (
							<table key={people} className={styles.lines}>
								<caption>{people} standard users, each month</caption>
								<tbody>
									{result.lines
										.filter((line) => line.monthly >= 0.005)
										.map((line) => (
											<tr key={line.label}>
												<th scope="row">{line.label}</th>
												<td>{cents(line.monthly)}</td>
											</tr>
										))}
								</tbody>
								<tfoot>
									<tr>
										<th scope="row">A month</th>
										<td>{cents(result.monthly)}</td>
									</tr>
								</tfoot>
							</table>
						);
					})}
				</div>
				<p className="small muted">{includedLine}</p>
			</div>
			<ul className={styles.notes}>
				{COST_NOTES.map((note) => (
					<li key={note}>{note}</li>
				))}
			</ul>
		</div>
	);
}
