// Bindings that `wrangler types` cannot see. Secrets are set with `wrangler secret put`, never in
// wrangler.jsonc.
interface Env {
	/**
	 * Set by the operator CLI, not in wrangler.jsonc: the host of the instance, and its alias hosts separated by
	 * commas. The Worker redirects each request to an alias host to the host, so the instance keeps one origin.
	 */
	ASTERRA_HOSTNAME?: string;
	ASTERRA_HOSTNAME_ALIASES?: string;
	/** Permits setup and a directory reset at 32 characters or more. Delete it after setup. */
	SETUP_TOKEN?: string;
	/**
	 * Deprecated. Admin › Chat keeps the Web Push key pair in the database. These secrets apply only until the
	 * first change there, which copies them. The pair is an uncompressed P-256 public key and a 32-byte
	 * private key, both in base64url.
	 */
	VAPID_PUBLIC_KEY?: string;
	VAPID_PRIVATE_KEY?: string;
	/** Deprecated, as the key pair. A mailto or https contact address for the push service. */
	VAPID_SUBJECT?: string;
	/**
	 * The Cloudflare API token for Workers AI through AI Gateway, when an owner or an admin did not save one in
	 * Admin › AI. A token of the settings wins. It is never in an API answer or in a log.
	 */
	AI_GATEWAY_TOKEN?: string;
	/**
	 * The Worker encrypts the secrets that it stores and must read back, with a key from this value. Without it,
	 * or with fewer than 32 characters, each save of such a secret fails: the Worker stores none of them as
	 * plaintext. A lost or changed value makes the sealed values unreadable. It is never in an API answer or in a
	 * log.
	 */
	ENCRYPTION_KEY?: string;
	/**
	 * Optional. Meet: the App ID and the App Secret of a Cloudflare Realtime SFU app, the fallback when Admin › Meet
	 * has no saved SFU app (`meet/settings.ts`). Without either, Meet is off. The secret has full control of the app:
	 * it is never in an API answer, in a log or in a browser.
	 */
	REALTIME_APP_ID?: string;
	REALTIME_APP_SECRET?: string;
	/**
	 * Optional. Meet: the key ID and the key API token of a Cloudflare Realtime TURN key, the fallback when Admin › Meet
	 * has no saved TURN key. Without either, browsers get only the STUN server of Cloudflare, and a strict firewall can
	 * stop the media.
	 */
	REALTIME_TURN_KEY_ID?: string;
	REALTIME_TURN_KEY_TOKEN?: string;
	/**
	 * Optional. The base URL of the Realtime API, `https://rtc.live.cloudflare.com/v1` by default. Only an https URL
	 * or a loopback URL is accepted. The end-to-end tests set a loopback stand-in here.
	 */
	REALTIME_API_BASE?: string;
}
