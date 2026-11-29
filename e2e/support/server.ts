// The address of the tests: the front server (`front.ts`), which sends each request to the local Worker. The port
// is not the port of `pnpm dev`, so the two can run at the same time.
export const PORT = 8799;
/** The port of `wrangler dev`. Only the front server uses it. */
export const WORKER_PORT = 8797;
export const BASE_URL = `http://localhost:${PORT}`;

/** The setup token of the local Worker. It exists only for this run, and only on this machine. */
export const SETUP_TOKEN = "e2e-setup-token-0123456789abcdef";

/** The encryption key of the local Worker. The Worker saves no secret without one. It exists only for this run. */
export const ENCRYPTION_KEY = "e2e-encryption-key-0123456789abcdef";
