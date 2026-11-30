import type { MetadataRoute } from "next";
import { isIndexable } from "../src/lib/security-headers.ts";
import { SITE_URL } from "../src/lib/site.ts";

export const dynamic = "force-static";

/** The development instance disallows all robots. The production instance lists the three sitemaps. */
export default function robots(): MetadataRoute.Robots {
	if (!isIndexable()) return { rules: { userAgent: "*", disallow: "/" } };
	return {
		rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/newsletter/"] },
		sitemap: [`${SITE_URL}/sitemap.xml`, `${SITE_URL}/docs/sitemap.xml`, `${SITE_URL}/changelog/sitemap.xml`],
	};
}
