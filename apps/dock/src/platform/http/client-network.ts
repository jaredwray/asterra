/**
 * The address of a client (`cf-connecting-ip`) for a limit. One network of IPv6 has a /64, so its addresses count as
 * one.
 */
export function clientNetwork(address: string): string {
	if (!address.includes(":")) return address;
	const [left = "", right] = address.split("::");
	const head = left === "" ? [] : left.split(":");
	const tail = right ? right.split(":") : [];
	const zeros = right === undefined ? 0 : Math.max(0, 8 - head.length - tail.length);
	return [...head, ...Array<string>(zeros).fill("0"), ...tail].slice(0, 4).join(":");
}
