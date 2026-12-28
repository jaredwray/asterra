import { SERVICE_NAMES, type Service } from "@asterra/contracts";
import { OperationError } from "./errors.ts";

/** The refusal of a service that is off. Each surface gives the same code and the same text. */
export function serviceDisabled(service: Service): OperationError {
	return new OperationError(
		"service_disabled",
		`${SERVICE_NAMES[service]} is turned off for this organization. An owner or an admin can turn it on in Admin › General.`,
	);
}

/** Refuses the work when the service is off. */
export function requireService(services: ReadonlySet<Service>, service: Service): void {
	if (!services.has(service)) throw serviceDisabled(service);
}
