"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { HEADER_LINKS } from "../content/nav.ts";
import { GITHUB_URL } from "../lib/site.ts";
import { buttonStyles } from "./Button.tsx";
import { CloseIcon, GitHubIcon, MenuIcon } from "./icons.tsx";
import { Logo } from "./Logo.tsx";
import { NavLinkItem } from "./NavLinkItem.tsx";
import styles from "./SiteHeader.module.css";

/** The sticky header. Below 900 px, a menu button opens the links in a modal dialog. */
export function SiteHeader() {
	const [scrolled, setScrolled] = useState(false);
	const dialogRef = useRef<HTMLDialogElement>(null);

	useEffect(() => {
		const onScroll = () => setScrolled(window.scrollY > 4);
		onScroll();
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, []);

	const openMenu = () => dialogRef.current?.showModal();
	const closeMenu = () => dialogRef.current?.close();

	return (
		<header className={[styles.header, scrolled ? styles.scrolled : ""].join(" ")}>
			<div className={`container ${styles.inner}`}>
				<Link href="/" className={styles.brand} aria-label="Asterra home">
					<Logo size={28} />
					<span>Asterra</span>
				</Link>
				<nav className={styles.nav} aria-label="Main">
					{HEADER_LINKS.map((link) => (
						<NavLinkItem key={link.href} link={link} className={styles.link} />
					))}
				</nav>
				<div className={styles.actions}>
					<a className={styles.iconLink} href={GITHUB_URL} rel="noopener" aria-label="Asterra on GitHub">
						<GitHubIcon size={20} />
					</a>
					<Link href="/#newsletter" className={`${buttonStyles.button} ${buttonStyles.primary} ${styles.cta}`}>
						Get updates
					</Link>
					<button className={styles.menuButton} type="button" aria-label="Open the menu" onClick={openMenu}>
						<MenuIcon size={22} />
					</button>
				</div>
			</div>
			<dialog ref={dialogRef} className={styles.sheet} aria-label="Menu">
				<div className={styles.sheetTop}>
					<span className={styles.brand}>
						<Logo size={28} />
						<span>Asterra</span>
					</span>
					<button className={styles.menuButton} type="button" aria-label="Close the menu" onClick={closeMenu}>
						<CloseIcon size={22} />
					</button>
				</div>
				<nav className={styles.sheetNav} aria-label="Menu">
					{HEADER_LINKS.map((link) => (
						<NavLinkItem key={link.href} link={link} className={styles.sheetLink} onClick={closeMenu} />
					))}
					<a className={styles.sheetLink} href={GITHUB_URL} rel="noopener">
						GitHub
					</a>
				</nav>
			</dialog>
		</header>
	);
}
