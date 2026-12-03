import {
	WEBHOOK_CAPTURE_MINUTES,
	WEBHOOK_LOG_DAYS,
	WEBHOOK_LOG_LIMITS,
	type WebhookLogSettings,
} from "@asterra/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { fullDate } from "../../lib/format.ts";
import { Select } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";
import { captureScope, daysLabel, minutesLabel, remainingText } from "./webhookLogModel.ts";

interface WebhookLogCardProps {
	settings: WebhookLogSettings;
	onChange: (settings: WebhookLogSettings) => void;
	/** The filters of the list. A new capture takes its scope from them. */
	principalId: string;
	endpointId: string;
	/** The name of a principal or an endpoint, for the text of a scope. */
	nameOf: (id: string) => string;
}

/**
 * The settings of the delivery log in Admin › Webhooks: the days that the log keeps (`webhooks.update_log_settings`),
 * and a capture that stores the bodies for a time (`webhooks.start_capture`, `webhooks.stop_capture`).
 */
export function WebhookLogCard({ settings, onChange, principalId, endpointId, nameOf }: WebhookLogCardProps) {
	const toast = useToast();
	const ids = { days: useId(), daysHint: useId(), minutes: useId(), heading: useId() };
	const [days, setDays] = useState(String(settings.retention_days));
	const [minutes, setMinutes] = useState(String(WEBHOOK_CAPTURE_MINUTES[0]));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(Date.now());
	// After Start or Stop, the focus goes to the button that replaces it.
	const captureButton = useRef<HTMLButtonElement>(null);
	const moveFocus = useRef(false);

	useEffect(() => setDays(String(settings.retention_days)), [settings.retention_days]);

	// The time left changes once each minute, so a screen reader does not read it at each poll.
	// A poll gives a new object for the same capture, so the end time starts the timer, not the object.
	const capture = settings.capture;
	const captureUntil = capture?.until ?? null;
	useEffect(() => {
		if (captureUntil === null) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [captureUntil]);

	useEffect(() => {
		if (moveFocus.current) captureButton.current?.focus();
		moveFocus.current = false;
	});

	async function run(action: () => Promise<WebhookLogSettings>, message: string, focus = false) {
		setBusy(true);
		setError(null);
		try {
			const saved = await action();
			moveFocus.current = focus;
			onChange(saved);
			toast({ message });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	function save(event: FormEvent) {
		event.preventDefault();
		void run(
			() => api.call("webhooks.update_log_settings", { retention_days: Number(days) }),
			Number(days) === 0 ? "The webhook log is off." : `The webhook log keeps ${daysLabel(Number(days))}.`,
		);
	}

	const scope = captureScope(principalId, endpointId);
	const scopeText = scope.endpoint_id
		? `each POST to ${nameOf(scope.endpoint_id)}`
		: scope.principal_id
			? `each POST of ${nameOf(scope.principal_id)}`
			: "each POST";
	const runningText =
		capture === null
			? ""
			: capture.endpoint_id
				? `each POST to ${nameOf(capture.endpoint_id)}`
				: capture.principal_id
					? `each POST of ${nameOf(capture.principal_id)}`
					: "each POST";
	const off = settings.retention_days === 0;

	return (
		<section className="panel-card mailbox-settings-card" aria-labelledby={ids.heading}>
			<h2 id={ids.heading} className="panel-title">
				Log settings
			</h2>
			<form className="webhook-log-form" onSubmit={save} noValidate>
				<div className="field">
					<label htmlFor={ids.days} className="field-label">
						Keep the log for
					</label>
					<Select
						id={ids.days}
						value={days}
						options={WEBHOOK_LOG_DAYS.map((value) => ({ value: String(value), label: daysLabel(value) }))}
						onChange={setDays}
						aria-describedby={ids.daysHint}
						disabled={busy}
					/>
					<p id={ids.daysHint} className="field-hint">
						The log keeps the time, the event, the endpoint and the status of each POST. Off writes no rows, and the
						next hourly cleanup removes the rows that exist.
					</p>
				</div>
				<button type="submit" className="button" disabled={busy || days === String(settings.retention_days)}>
					Save
				</button>
			</form>

			<h3 className="webhook-detail-title">Capture</h3>
			<p className="field-hint">
				A capture also keeps the request body and the start of the response body of each POST in its scope. Asterra
				removes these bodies after {WEBHOOK_LOG_LIMITS.bodyHours} hours. The list refreshes while a capture runs.
			</p>
			{off && <p className="row-note">Turn on the log to start a capture.</p>}
			{capture !== null ? (
				<div className="webhook-capture">
					<p>
						<span className="status">Capturing</span> {runningText}. Ends at {fullDate(capture.until)} (
						{remainingText(capture.until, now)}).
					</p>
					<p className="row-note">Started by {nameOf(capture.started_by)}.</p>
					<button
						ref={captureButton}
						type="button"
						className="button"
						disabled={busy}
						onClick={() => void run(() => api.call("webhooks.stop_capture", {}), "The capture stopped.", true)}
					>
						Stop capture
					</button>
				</div>
			) : (
				!off && (
					<div className="webhook-capture">
						<p>The capture keeps the bodies of {scopeText}. The filters of the list set the scope.</p>
						<div className="field">
							<label htmlFor={ids.minutes} className="field-label">
								Duration
							</label>
							<Select
								id={ids.minutes}
								value={minutes}
								options={WEBHOOK_CAPTURE_MINUTES.map((value) => ({ value: String(value), label: minutesLabel(value) }))}
								onChange={setMinutes}
								disabled={busy}
							/>
						</div>
						<button
							ref={captureButton}
							type="button"
							className="button"
							disabled={busy}
							onClick={() =>
								void run(
									() => api.call("webhooks.start_capture", { ...scope, minutes: Number(minutes) }),
									"The capture started.",
									true,
								)
							}
						>
							Start capture
						</button>
					</div>
				)
			)}
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}
