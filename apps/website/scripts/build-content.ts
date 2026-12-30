// The content build of the website. Run it before `next build` (the `content` script of package.json does).
// 1. The AVIF and WebP variants of the screenshots, the Open Graph picture, and the logo.
// 2. The docs site (/docs/) and the changelog site (/changelog/), with docula.
// 3. public/_headers, with the hashes of the inline scripts of the docula pages.
import path from "node:path";
import { prepareChangelog } from "./lib/changelog.ts";
import { prepareDocs } from "./lib/docs.ts";
import { runDocula } from "./lib/docula.ts";
import { writeHeaders } from "./lib/headers.ts";
import { buildImages, buildLogo } from "./lib/images.ts";
import { PUBLIC_DIR } from "./lib/paths.ts";

const started = Date.now();
const images = [...(await buildImages()), await buildLogo()];
console.log(`build-content: ${images.length} picture files`);
await runDocula(await prepareDocs(), path.join(PUBLIC_DIR, "docs"));
console.log("build-content: docs");
await runDocula(await prepareChangelog(), path.join(PUBLIC_DIR, "changelog"));
console.log("build-content: changelog");
await writeHeaders();
console.log(`build-content: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
