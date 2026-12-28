import { z } from "./zod.ts";

/** The id of a room of Chat: a room (`rm_…`) or a direct message (`dm_…`). */
export const RoomId = z
	.string()
	.regex(/^(?:rm|dm)_[0-9A-HJKMNP-TV-Z]{26}$/, "must be the id of a room: it starts with rm_ or dm_");

/**
 * One mailbox address, without a display name. The pattern refuses spaces, line breaks, angle
 * brackets, quotes, commas and semicolons, so an address can never inject a header or a second
 * recipient.
 */
export const EmailAddress = z
	.string()
	.trim()
	.max(254)
	.regex(
		/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/,
		"must be one email address, such as ada@example.com",
	);

/** The pattern of the part of an id after its prefix and the "_". */
export const ID_CHARS = "[0-9A-HJKMNP-TV-Z]{26}";

/** A prefixed, time-sortable id such as `thr_01JD…`. */
export function prefixedId(prefix: string) {
	return z.string().regex(new RegExp(`^${prefix}_${ID_CHARS}$`), `must be an id that starts with ${prefix}_`);
}

/** An ISO 8601 timestamp in UTC. */
export const Timestamp = z.iso.datetime();

/** The hours in which a document knows an idempotency key of docs.edit, versions.restore or versions.create. */
export const EDIT_KEY_HOURS = 24;

/** A display name and an address, as they appear in mail headers. */
export const Address = z.object({
	name: z.string().nullable(),
	address: z.string(),
});
export type Address = z.infer<typeof Address>;
