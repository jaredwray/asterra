// The entry of the Worker. It re-exports the handler that `opennextjs-cloudflare build` writes. This file always
// exists, so `wrangler types` writes the same worker-configuration.d.ts before and after a build.
// biome-ignore lint/suspicious/noTsIgnore: the reason is in the next line.
// @ts-ignore: .open-next/worker.js exists only after the build. With @ts-expect-error, the check fails after a build.
export { default } from "./.open-next/worker.js";
