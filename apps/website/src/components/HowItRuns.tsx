import type { HOW_IT_RUNS } from "../content/home.ts";
import styles from "./HowItRuns.module.css";

type Diagram = Pick<typeof HOW_IT_RUNS, "clients" | "host" | "worker" | "stores" | "edges" | "account">;

/**
 * The parts of an instance, as a diagram in HTML: the clients reach one hostname, and one Worker in the account of
 * the customer uses the storage and the services of Cloudflare. Each part is real.
 */
export function HowItRuns({ clients, host, worker, stores, edges, account }: Diagram) {
	return (
		<figure className={styles.figure} data-reveal>
			<ul className={styles.clients} aria-label="Clients">
				{clients.map((client) => (
					<li key={client}>{client}</li>
				))}
			</ul>
			<p className={styles.host}>
				<span aria-hidden="true" className={styles.arrow} />
				{host}
			</p>
			<div className={styles.account}>
				<p className={styles.accountLabel}>{account}</p>
				<div className={styles.worker}>
					<strong>{worker.title}</strong>
					<span>{worker.text}</span>
				</div>
				<ul className={styles.stores}>
					{stores.map((store) => (
						<li key={store.title}>
							<strong>{store.title}</strong>
							<span>{store.text}</span>
						</li>
					))}
				</ul>
				<ul className={styles.edges}>
					{edges.map((edge) => (
						<li key={edge.title}>
							<strong>{edge.title}</strong>
							<span>{edge.text}</span>
						</li>
					))}
				</ul>
			</div>
		</figure>
	);
}
