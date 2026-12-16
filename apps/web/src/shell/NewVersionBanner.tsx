/**
 * The notice of offline mode when the instance has a new build of the web app. The window does not load again by
 * itself while it is visible or has open work. The person chooses when.
 */
export function NewVersionBanner() {
	return (
		<p className="app-banner" role="status">
			New version available.{" "}
			<button type="button" className="link-button" onClick={() => window.location.reload()}>
				Reload
			</button>
		</p>
	);
}
