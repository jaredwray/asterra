export const CURSOR_COLORS = 6;

/**
 * The number of the color of a principal, from 0 to `CURSOR_COLORS` - 1: the same one in each browser, for the cursor
 * and for the list in the header. The class is `live-color-{number}`.
 */
export function cursorColor(principalId: string): number {
	let sum = 0;
	for (const char of principalId) sum = (sum * 31 + char.charCodeAt(0)) >>> 0;
	return sum % CURSOR_COLORS;
}
