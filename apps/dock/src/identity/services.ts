import { enabledServices, SERVICES, type Service, type ServiceSettings } from "@asterra/contracts";
import { requireService } from "../platform/index.ts";

// The core services of the organization that are on. One row of the D1 table `service_settings`. `authenticate` reads
// it for each request, so a change applies to the next request. A surface without a caller (inbound mail, a public
// document, a guest of a meeting, an alarm) reads it here. Nothing caches it.

type Row = Record<Service, number>;

function toSettings(row: Row | null): ServiceSettings {
	// A missing row reads as each service on, as in a new organization.
	return {
		mail: row?.mail !== 0,
		calendar: row?.calendar !== 0,
		chat: row?.chat !== 0,
		meet: row?.meet !== 0,
		drive: row?.drive !== 0,
	};
}

const COLUMNS = SERVICES.join(", ");

/** Reads the setting. A failure of D1 throws. */
export async function readServiceSettings(db: D1Database): Promise<ServiceSettings> {
	return toSettings(await db.prepare(`SELECT ${COLUMNS} FROM service_settings WHERE id = 1`).first<Row>());
}

/** The services that are on. */
export async function readServices(db: D1Database): Promise<ReadonlySet<Service>> {
	return new Set(enabledServices(await readServiceSettings(db)));
}

/** Refuses the work of a surface without a caller when the service is off. */
export async function assertService(db: D1Database, service: Service): Promise<void> {
	requireService(await readServices(db), service);
}

/** Changes the services that `change` names, in one statement, so two changes at the same time both stay. */
export async function updateServiceSettings(
	db: D1Database,
	change: { [S in Service]?: boolean | undefined },
	now: number,
): Promise<ServiceSettings> {
	const values = SERVICES.map((service) => (change[service] === undefined ? null : Number(change[service])));
	const slot = (index: number) => `?${index + 2}`;
	const row = await db
		.prepare(
			`INSERT INTO service_settings (id, updated_at, ${COLUMNS})
			VALUES (1, ?1, ${SERVICES.map((_, index) => `COALESCE(${slot(index)}, 1)`).join(", ")})
			ON CONFLICT (id) DO UPDATE SET updated_at = ?1,
				${SERVICES.map((service, index) => `${service} = COALESCE(${slot(index)}, ${service})`).join(", ")}
			RETURNING ${COLUMNS}`,
		)
		.bind(now, ...values)
		.first<Row>();
	return toSettings(row);
}
