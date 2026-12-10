// The paths of the web app. The web app and the dock Worker share this list: the web app shows a page
// only under these segments, and the Worker answers each other path with the status 404.

/**
 * The first segment of each path of the web app. `/` is also a path of the web app. A new page with a new
 * first segment needs its segment here: without it, the web app shows the "not found" page for its path.
 */
const APP_PATH_SEGMENTS = [
	"activity",
	"admin",
	"calendar",
	"chat",
	"connect",
	"docs",
	"drive",
	"invite",
	"jobs",
	"mail",
	"meet",
	"people",
	"settings",
	"sheets",
] as const;

/** True for `/` and for a path whose first segment is in `APP_PATH_SEGMENTS`. A bad percent escape gives false. */
export function isAppPath(pathname: string): boolean {
	const first = pathname.split("/").find((part) => part !== "");
	if (first === undefined) return true;
	try {
		return (APP_PATH_SEGMENTS as readonly string[]).includes(decodeURIComponent(first));
	} catch {
		return false;
	}
}
