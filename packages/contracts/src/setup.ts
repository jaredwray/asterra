import { z } from "zod";
import { EmailAddress } from "./common.ts";
import { DisplayName, Principal } from "./directory.ts";
import { MailDomain } from "./domains.ts";
import { Password } from "./signin.ts";

// First-run setup (`/auth/setup`). Setup creates a credential, so it is a ceremony and not an
// operation: it has no REST route in the registry and no MCP tool. The dock Worker and the web app
// share these schemas.

/** The shortest `SETUP_TOKEN` secret that turns setup on. A shorter secret keeps setup off. */
export const SETUP_TOKEN_MIN_LENGTH = 32;

/**
 * `GET /auth/setup`. A valid token permits setup or a fresh start without a directory query.
 * Otherwise, setup is available only when the directory is empty.
 */
export const SetupStatus = z.discriminatedUnion("setup_needed", [
	z.object({
		setup_needed: z.literal(true),
		/** `missing`: no `SETUP_TOKEN` secret. `too_short`: shorter than `SETUP_TOKEN_MIN_LENGTH`. */
		setup_token: z.enum(["missing", "too_short", "ready"]),
		start_fresh_available: z.boolean().optional(),
	}),
	z.object({ setup_needed: z.literal(false) }),
]);
export type SetupStatus = z.infer<typeof SetupStatus>;

/**
 * The `200` response of `POST /auth/setup/verify`, after the token is correct.
 * - `empty`: setup without a reset creates the first owner.
 * - `has_accounts`: setup without a reset keeps the directory, and the person signs in.
 * - `unknown`: the directory query failed, for example with an old schema. A fresh start stays available.
 */
export const SetupVerifyResult = z.object({ directory: z.enum(["empty", "has_accounts", "unknown"]) });
export type SetupVerifyResult = z.infer<typeof SetupVerifyResult>;

/**
 * The body of `POST /auth/setup`. The setup token goes in the `Authorization` header. The owner signs
 * in with the address and the password. After setup, the owner can turn on two-step verification
 * (`account.create_totp_secret` and `account.enable_totp`).
 */
export const SetupInput = z.strictObject({
	mail_domain: MailDomain,
	display_name: DisplayName,
	address: EmailAddress,
	password: Password,
	/** Explicit consent to delete the directory before the new owner is created. */
	start_fresh: z.literal("DELETE DIRECTORY").optional(),
});
export type SetupInput = z.infer<typeof SetupInput>;

/**
 * The `201` response of `POST /auth/setup`: the owner. Setup creates no API token. The owner signs in with the
 * address and the password, and creates a token in the session (`account.create_api_key`).
 */
export const SetupResult = z.object({
	principal: Principal,
});
export type SetupResult = z.infer<typeof SetupResult>;
