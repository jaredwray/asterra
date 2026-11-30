// The confirmation mail. No pictures, no tracking pixel and no tracked links.

export type ConfirmationMail = { subject: string; text: string; html: string };

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

export function confirmationMail(confirmUrl: string, unsubscribeUrl: string): ConfirmationMail {
	const subject = "Confirm your address for Asterra updates";
	const text = [
		"You asked for product updates from Asterra.",
		"",
		"Open this link to confirm your address:",
		confirmUrl,
		"",
		"The link stops in 48 hours. If you did not ask for this, ignore this message. We will not send you more mail.",
		"",
		`To remove your address at any time: ${unsubscribeUrl}`,
		"",
	].join("\n");
	const confirm = escapeHtml(confirmUrl);
	const unsubscribe = escapeHtml(unsubscribeUrl);
	const html = `<!doctype html>
<html lang="en">
<body style="margin:0;padding:32px 16px;background:#f5f5f3;color:#171717;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;font-size:16px;line-height:1.6">
<div style="max-width:520px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e5e5;border-radius:14px">
<p style="margin:0 0 8px;font-weight:700;font-size:18px">Asterra</p>
<p style="margin:0 0 24px">You asked for product updates from Asterra.</p>
<p style="margin:0 0 24px"><a href="${confirm}" style="display:inline-block;padding:12px 20px;background:#171717;color:#fafafa;border-radius:10px;font-weight:600;text-decoration:none">Confirm your address</a></p>
<p style="margin:0 0 16px;color:#6b6b6b;font-size:14px">The link stops in 48 hours. If you did not ask for this, ignore this message. We will not send you more mail.</p>
<p style="margin:0;color:#6b6b6b;font-size:14px"><a href="${unsubscribe}" style="color:#6b6b6b">Remove my address</a></p>
</div>
</body>
</html>
`;
	return { subject, text, html };
}
