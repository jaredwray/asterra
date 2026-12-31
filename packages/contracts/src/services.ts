import type { Operation } from "./operation.ts";
import { z } from "./zod.ts";

/**
 * The core services that an owner or an admin can turn on and off for the organization. Docs, Sheets and their
 * versions are part of Drive. Accounts, the directory, notifications, webhooks, AI, feedback and backups are not
 * in the list: they stay on.
 */
export const SERVICES = ["mail", "calendar", "chat", "meet", "drive"] as const;
export type Service = (typeof SERVICES)[number];

export const SERVICE_NAMES: Readonly<Record<Service, string>> = {
	mail: "Mail",
	calendar: "Calendar",
	chat: "Chat",
	meet: "Meet",
	drive: "Drive",
};

/** For each service, true when it is on. Each service is on in a new organization. */
export const ServiceSettings = z.object({
	mail: z.boolean(),
	calendar: z.boolean(),
	chat: z.boolean(),
	meet: z.boolean(),
	drive: z.boolean(),
} satisfies Record<Service, z.ZodBoolean>);
export type ServiceSettings = z.infer<typeof ServiceSettings>;

/** The service of each operation domain (the name before the dot). Null: the domain is always on. */
export const DOMAIN_SERVICES: Readonly<Record<string, Service | null>> = {
	mail: "mail",
	calendar: "calendar",
	chat: "chat",
	meet: "meet",
	drive: "drive",
	docs: "drive",
	sheets: "drive",
	versions: "drive",
	comments: "drive",
	account: null,
	directory: null,
	oauth: null,
	webhooks: null,
	notifications: null,
	ai: null,
	feedback: null,
	backups: null,
};

/**
 * The operations that stay on while their service is off: the settings of the organization, so an admin can
 * prepare a service first, and the notification settings, which Calendar uses too. A call that goes on while Meet is
 * off also keeps the operations that make it smaller, so its host can remove a participant and end it.
 */
export const ALWAYS_ON_OPERATIONS: ReadonlySet<string> = new Set([
	"mail.get_org_settings",
	"mail.update_org_settings",
	"calendar.get_org_settings",
	"calendar.update_org_settings",
	"meet.get_settings",
	"meet.update_settings",
	"meet.test_connection",
	"meet.deny_participant",
	"meet.remove_participant",
	"meet.end_meeting",
	"versions.get_settings",
	"versions.update_settings",
	"comments.get_settings",
	"comments.update_settings",
	"chat.get_push_settings",
	"chat.update_push_settings",
	"chat.rotate_push_keys",
	"chat.get_notification_settings",
	"chat.set_notification_settings",
	"chat.subscribe_push",
	"chat.unsubscribe_push",
]);

/** The operations that use a second service. */
const SECOND_SERVICES: Readonly<Record<string, Service>> = {
	"chat.start_call": "meet",
	"chat.open_meeting_room": "meet",
	"calendar.get_mail_invitation": "mail",
	"calendar.respond_to_mail_invitation": "mail",
};

/** The services that an operation needs. An empty list: the operation is always on. */
export function operationServices(operation: Pick<Operation, "name">): readonly Service[] {
	const { name } = operation;
	if (ALWAYS_ON_OPERATIONS.has(name)) return [];
	const service = DOMAIN_SERVICES[name.slice(0, name.indexOf("."))];
	if (!service) return [];
	const second = SECOND_SERVICES[name];
	return second ? [service, second] : [service];
}

/** The first service that the operation needs and that is off, or null. */
export function disabledServiceOf(operation: Pick<Operation, "name">, services: ReadonlySet<Service>): Service | null {
	return operationServices(operation).find((service) => !services.has(service)) ?? null;
}

/** The services that are on, in the order of `SERVICES`. */
export function enabledServices(settings: ServiceSettings): Service[] {
	return SERVICES.filter((service) => settings[service]);
}
