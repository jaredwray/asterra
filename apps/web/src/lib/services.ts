import { SERVICES, type Service } from "@asterra/contracts";
import { useSession, type Whoami } from "../features/auth/session.tsx";
import { ACTIVITY_PATH, CALENDAR_PATH, CHAT_PATH, DRIVE_PATH, INBOX_PATH, MEET_PATH } from "../routes.ts";

// The core services that are on for the organization (`directory.update_service_settings`). The server refuses each call
// to a service that is off. These helpers only keep the app from links and calls that cannot work.

const ALL: readonly Service[] = SERVICES;

/**
 * The services that are on. The answer of `account.whoami` that offline mode saved before this field existed has no
 * list: each service is then on.
 */
export function servicesOf(whoami: Omit<Whoami, "services"> & { services?: readonly Service[] }): readonly Service[] {
	return whoami.services ?? ALL;
}

/** True when the service is on for the organization of the signed-in person. */
export function useService(service: Service): boolean {
	return servicesOf(useSession().whoami).includes(service);
}

/** The order in which a service gives the first page of the app. */
const HOMES: readonly [Service, string][] = [
	["mail", INBOX_PATH],
	["chat", CHAT_PATH],
	["calendar", CALENDAR_PATH],
	["drive", DRIVE_PATH],
	["meet", MEET_PATH],
];

/** The first page of the app: the inbox, or the page of the first service that is on. Activity is always there. */
export function homePath(services: readonly Service[]): string {
	return HOMES.find(([service]) => services.includes(service))?.[1] ?? ACTIVITY_PATH;
}

/** The path and the text of a link to the first page of the app. */
export function useHome(): { path: string; label: string } {
	const path = homePath(servicesOf(useSession().whoami));
	return { path, label: path === INBOX_PATH ? "Go to the inbox" : "Go to the first page" };
}
