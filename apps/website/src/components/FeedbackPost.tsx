"use client";

import { type ReactNode, useState } from "react";
import type { PublicPost } from "../feedback/types.ts";
import styles from "./Feedback.module.css";

const KIND_LABEL = { bug: "Bug", idea: "Idea" } as const;

/** Long text shows in part, and the reader opens the rest. */
const SHORT_CHARS = 600;

function date(value: string | null): string | null {
	if (!value) return null;
	return new Date(value).toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

/**
 * One feedback post. All text is plain text: React escapes it, and the site never renders Markdown or HTML from a
 * post. The attachment links go to the instance of the person, so they open in a new tab with no referrer.
 */
export function FeedbackPost({ post, aside }: { post: PublicPost; aside?: ReactNode }) {
	const published = date(post.published_at);
	const long = post.description.length > SHORT_CHARS;
	const [open, setOpen] = useState(false);
	let images = 0;
	let videos = 0;
	return (
		<article className={styles.post} aria-labelledby={`post-${post.id}`}>
			{aside}
			<div className={styles.body}>
				<p className={styles.meta}>
					<span className={`${styles.kind} ${styles[post.kind]}`}>{KIND_LABEL[post.kind]}</span>
					<span>{post.author_name ? `From ${post.author_name}` : "From a person who did not share a name"}</span>
					{published ? <time dateTime={post.published_at ?? undefined}>{published}</time> : null}
				</p>
				<h2 id={`post-${post.id}`} className={styles.title}>
					{post.title}
				</h2>
				<p className={styles.text}>
					{long && !open ? `${post.description.slice(0, SHORT_CHARS).trimEnd()}…` : post.description}
				</p>
				{long ? (
					<button type="button" className={styles.toggle} aria-expanded={open} onClick={() => setOpen(!open)}>
						{open ? "Show less" : "Show all"}
					</button>
				) : null}
				{post.attachments.length > 0 ? (
					<ul className={styles.attachments} aria-label="Attachments">
						{post.attachments.map((item) => {
							const label = item.kind === "image" ? `Screenshot ${++images}` : `Screen recording ${++videos}`;
							return (
								<li key={item.url}>
									<a
										className="text-link"
										href={item.url}
										target="_blank"
										rel="noopener noreferrer nofollow ugc"
										referrerPolicy="no-referrer"
									>
										{label}
									</a>
								</li>
							);
						})}
					</ul>
				) : null}
				{post.app_version || post.page ? (
					<p className={styles.facts}>
						{post.app_version ? `Asterra ${post.app_version}` : null}
						{post.app_version && post.page ? " · " : null}
						{post.page ? `Page: ${post.page}` : null}
					</p>
				) : null}
			</div>
		</article>
	);
}
