// Runs before the first paint. It applies the theme choice that the site and the docs share. docula keeps the
// choice in localStorage under "docula:theme:<host>", with the value light, dark or system.
(() => {
	const root = document.documentElement;
	try {
		const mode = localStorage.getItem(`docula:theme:${location.host}`);
		if (mode === "light" || mode === "dark") root.dataset.theme = mode;
	} catch {
		// Storage is not available. The page follows the system theme.
	}
	if (!matchMedia("(prefers-reduced-motion: reduce)").matches) root.dataset.motion = "on";
})();
