import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { SiteFooter } from "../src/components/SiteFooter.tsx";
import { SiteHeader } from "../src/components/SiteHeader.tsx";
import { isIndexable } from "../src/lib/security-headers.ts";
import { SITE_DESCRIPTION, SITE_NAME, SITE_TITLE, SITE_URL } from "../src/lib/site.ts";
import "./globals.css";

export const metadata: Metadata = {
	metadataBase: new URL(SITE_URL),
	title: { default: SITE_TITLE, template: `%s · ${SITE_NAME}` },
	description: SITE_DESCRIPTION,
	applicationName: SITE_NAME,
	alternates: { canonical: "/" },
	robots: isIndexable() ? { index: true, follow: true } : { index: false, follow: false },
	openGraph: {
		type: "website",
		siteName: SITE_NAME,
		title: SITE_TITLE,
		description: SITE_DESCRIPTION,
		url: "/",
		images: [
			{
				url: "/og.png",
				width: 1200,
				height: 630,
				alt: "Asterra: mail, chat and documents on your own Cloudflare account. Open source, on one hostname.",
			},
		],
	},
	twitter: { card: "summary_large_image", title: SITE_TITLE, description: SITE_DESCRIPTION, images: ["/og.png"] },
};

export const viewport: Viewport = {
	themeColor: [
		{ media: "(prefers-color-scheme: light)", color: "#ffffff" },
		{ media: "(prefers-color-scheme: dark)", color: "#171717" },
	],
};

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		// theme-init.js sets data-theme and data-motion on <html> before React runs.
		<html lang="en" suppressHydrationWarning>
			<head>
				{/* A synchronous external script: it applies the theme before the first paint, and the CSP allows it. */}
				<script src="/theme-init.js" />
			</head>
			<body>
				<a className="skip-link" href="#main">
					Skip to the content
				</a>
				<SiteHeader />
				<main id="main" tabIndex={-1}>
					{children}
				</main>
				<SiteFooter />
			</body>
		</html>
	);
}
