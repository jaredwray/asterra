import Link from "next/link";
import type { ReactNode } from "react";
import styles from "./Button.module.css";

type Common = {
	variant?: "primary" | "secondary" | "ghost";
	size?: "md" | "lg";
	children: ReactNode;
	className?: string | undefined;
};

type LinkButtonProps = Common & { href: string; external?: boolean };

function classes({ variant = "primary", size = "md", className }: Common): string {
	return [styles.button, styles[variant], styles[size], className].filter(Boolean).join(" ");
}

/** A link that looks like a button. A link inside the site uses next/link. */
export function LinkButton({ href, external = false, ...rest }: LinkButtonProps) {
	if (external || /^https?:/.test(href)) {
		return (
			<a className={classes(rest)} href={href} rel="noopener">
				{rest.children}
			</a>
		);
	}
	// The docs and the changelog are static files, not Next routes: a plain link loads them.
	if (href.startsWith("/docs/") || href.startsWith("/changelog/")) {
		return (
			<a className={classes(rest)} href={href}>
				{rest.children}
			</a>
		);
	}
	return (
		<Link className={classes(rest)} href={href}>
			{rest.children}
		</Link>
	);
}

type ButtonProps = Common & {
	type?: "button" | "submit";
	busy?: boolean;
	disabled?: boolean;
	onClick?: () => void;
};

export function Button({ type = "button", busy = false, disabled = false, onClick, ...rest }: ButtonProps) {
	return (
		<button
			className={classes(rest)}
			type={type}
			disabled={disabled || busy}
			aria-busy={busy || undefined}
			onClick={onClick}
		>
			{busy ? <span className={styles.spinner} aria-hidden="true" /> : null}
			{rest.children}
		</button>
	);
}

export { styles as buttonStyles };
