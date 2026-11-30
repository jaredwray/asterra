import Link from "next/link";
import type { NavLink } from "../content/nav.ts";

/** A link of the header or the footer. The docs and the changelog are static files, so they get a plain link. */
type NavLinkItemProps = { link: NavLink; className?: string | undefined; onClick?: (() => void) | undefined };

export function NavLinkItem({ link, className, onClick }: NavLinkItemProps) {
	if (link.external) {
		return (
			<a className={className} href={link.href} rel="noopener" onClick={onClick}>
				{link.label}
			</a>
		);
	}
	if (link.href.startsWith("/docs/") || link.href.startsWith("/changelog/")) {
		return (
			<a className={className} href={link.href} onClick={onClick}>
				{link.label}
			</a>
		);
	}
	return (
		<Link className={className} href={link.href} {...(onClick ? { onClick } : {})}>
			{link.label}
		</Link>
	);
}
