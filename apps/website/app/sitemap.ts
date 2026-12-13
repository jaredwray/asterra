import type { MetadataRoute } from "next";
import { SITE_URL } from "../src/lib/site.ts";

export const dynamic = "force-static";

/** The Next pages. docula writes the sitemaps of /docs/ and /changelog/. */
export default function sitemap(): MetadataRoute.Sitemap {
	return [
		{ url: `${SITE_URL}/`, changeFrequency: "weekly", priority: 1 },
		{ url: `${SITE_URL}/download`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/feedback`, changeFrequency: "daily", priority: 0.6 },
	];
}
