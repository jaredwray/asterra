import { useEffect, useRef } from "react";
import { connectionDown, onConnection } from "./connection.ts";

/**
 * Calls `reload` when the server answers again, while the page shows a saved answer. The page then shows the
 * answer of the server, and the saved mark goes.
 */
export function useReloadWhenBack(saved: boolean, reload: () => void): void {
	const latest = useRef(reload);
	latest.current = reload;
	useEffect(() => {
		if (!saved) return;
		return onConnection(() => {
			if (!connectionDown()) latest.current();
		});
	}, [saved]);
}
