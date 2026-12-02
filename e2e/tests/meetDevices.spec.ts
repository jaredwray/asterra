import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
	connectionCount,
	createMeeting,
	expectMediaFlows,
	launchMediaBrowser,
	mediaContext,
	signInMedia,
} from "../support/meet.ts";
import { BASE_URL } from "../support/server.ts";

// The microphone and the camera of each person. The browser of the host has three synthetic cameras and three
// synthetic microphones. The test uses `fake_device_0` and `fake_device_2`: WebRTC cannot encode the picture format
// of `fake_device_1`. The browser keeps the choice for each person.

test.describe.configure({ timeout: 120_000 });

let hostBrowser: Browser;
let guestBrowser: Browser;

test.beforeAll(async () => {
	hostBrowser = await launchMediaBrowser({ cameras: 3 });
	guestBrowser = await launchMediaBrowser();
});

test.afterAll(async () => {
	await hostBrowser?.close();
	await guestBrowser?.close();
});

/** The names of the devices that the page sends now, over its open connections. */
async function sentDevices(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		((window as unknown as { __meetConnections?: RTCPeerConnection[] }).__meetConnections ?? [])
			.filter((pc) => pc.connectionState !== "closed")
			.flatMap((pc) => pc.getSenders().map((sender) => sender.track?.label ?? ""))
			.filter((label) => label !== "")
			.sort(),
	);
}

/** The name of the camera of the preview before the join. */
async function previewCamera(page: Page): Promise<string> {
	return page
		.locator('video[aria-label="Your camera"]')
		.evaluate((video: HTMLVideoElement) => (video.srcObject as MediaStream | null)?.getVideoTracks()[0]?.label ?? "")
		.catch(() => "");
}

async function select(page: Page, label: string, option: string) {
	await page.getByRole("combobox", { name: label }).click();
	await page.getByRole("option", { name: option, exact: true }).click();
	await expect(page.getByRole("combobox", { name: label })).toHaveText(option);
}

async function signInAs(context: BrowserContext, person: string) {
	const response = await context.request.post("/auth/session", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { address: `${person}@example.com`, password: `${person} local password` },
	});
	expect(response.status(), `sign-in of ${person}`).toBe(200);
}

test("each person selects a microphone and a camera, changes them in the call, and the browser keeps the choice", async () => {
	const context = await signInMedia(hostBrowser, "nadia");
	const meeting = await createMeeting(context, "Device check");
	const page = await context.newPage();
	await page.goto(`/meet/${meeting.code}`);
	await expect(page.getByRole("combobox", { name: "Camera" })).toHaveText("fake_device_0");

	// Before the join: the preview changes to the selected devices.
	await select(page, "Camera", "fake_device_2");
	await select(page, "Microphone", "Fake Audio Input 2");
	await expect.poll(() => previewCamera(page)).toBe("fake_device_2");

	// The call sends the selected devices.
	await page.getByRole("button", { name: "Start the meeting" }).click();
	await expect(page.getByRole("button", { name: "Leave call" })).toBeVisible();
	await expect.poll(() => sentDevices(page)).toEqual(["Fake Audio Input 2", "fake_device_2"]);

	const guestContext = await mediaContext(guestBrowser);
	const guest = await guestContext.newPage();
	await guest.goto(`/meet/${meeting.code}`);
	await guest.getByLabel("Your name").fill("Grace Guest");
	await guest.getByRole("button", { name: "Ask to join" }).click();
	await page.getByRole("button", { name: "Admit Grace Guest" }).click();
	await expect(guest.getByRole("button", { name: "Leave call" })).toBeVisible();
	await expectMediaFlows(guest);

	// In the call: a different device goes on the same connection, and the guest still gets audio and video.
	await page.getByRole("button", { name: "Settings" }).click();
	const dialog = page.getByRole("dialog", { name: "Settings" });
	await expect(dialog).toBeVisible();
	await select(page, "Camera", "fake_device_0");
	await select(page, "Microphone", "Fake Audio Input 1");
	await expect.poll(() => sentDevices(page)).toEqual(["Fake Audio Input 1", "fake_device_0"]);
	expect(await connectionCount(page)).toBe(1);
	await expectMediaFlows(guest);

	// While the camera is off, the choice changes, and "Turn on camera" opens that camera.
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Turn off camera" }).click();
	await page.getByRole("button", { name: "Settings" }).click();
	await select(page, "Camera", "fake_device_2");
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Turn on camera" }).click();
	await expect.poll(() => sentDevices(page)).toEqual(["Fake Audio Input 1", "fake_device_2"]);

	// The browser keeps the choice of Nadia for the next call.
	await page.getByRole("button", { name: "Leave call" }).click();
	await page.goto(`/meet/${meeting.code}`);
	await expect(page.getByRole("combobox", { name: "Camera" })).toHaveText("fake_device_2");
	await expect(page.getByRole("combobox", { name: "Microphone" })).toHaveText("Fake Audio Input 1");
	await expect.poll(() => previewCamera(page)).toBe("fake_device_2");

	// A different person in the same browser has a choice of their own.
	await signInAs(context, "tomasz");
	await page.goto(`/meet/${meeting.code}`);
	await expect(page.getByRole("button", { name: "Join now" })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Camera" })).toHaveText("fake_device_0");
	await expect(page.getByRole("combobox", { name: "Microphone" })).not.toHaveText("Fake Audio Input 1");

	await guestContext.close();
	await context.close();
});

/** Holds each `replaceTrack` of the page until the test calls `window.__releaseReplace`. */
const HOLD_REPLACE = `
(() => {
	const original = RTCRtpSender.prototype.replaceTrack;
	RTCRtpSender.prototype.replaceTrack = function (track) {
		if (!window.__holdReplace) return original.call(this, track);
		return new Promise((done, fail) => {
			window.__releaseReplace = () => original.call(this, track).then(done, fail);
		});
	};
})();
`;

test("a mute while the microphone changes applies to the new microphone", async () => {
	const context = await signInMedia(hostBrowser, "nadia");
	await context.addInitScript(HOLD_REPLACE);
	const meeting = await createMeeting(context, "Mute during a change");
	const page = await context.newPage();
	await page.goto(`/meet/${meeting.code}`);
	await page.getByRole("button", { name: "Start the meeting" }).click();
	await expect.poll(() => sentDevices(page)).toEqual(["Fake Default Audio Input", "fake_device_0"]);

	// The change of the microphone waits in `replaceTrack`. The person mutes in that time.
	await page.evaluate(() => {
		(window as unknown as { __holdReplace: boolean }).__holdReplace = true;
	});
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("combobox", { name: "Microphone" }).click();
	await page.getByRole("option", { name: "Fake Audio Input 2", exact: true }).click();
	await expect.poll(() => page.evaluate(() => "__releaseReplace" in window)).toBe(true);
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Mute" }).click();
	await expect(page.getByRole("button", { name: "Unmute" })).toBeVisible();
	await page.evaluate(() => (window as unknown as { __releaseReplace(): void }).__releaseReplace());

	// The new microphone sends silence, as the button and the server show.
	await expect.poll(() => sentDevices(page)).toEqual(["Fake Audio Input 2", "fake_device_0"]);
	const enabled = await page.evaluate(() =>
		((window as unknown as { __meetConnections: RTCPeerConnection[] }).__meetConnections ?? [])
			.filter((pc) => pc.connectionState !== "closed")
			.flatMap((pc) => pc.getSenders())
			.filter((sender) => sender.track?.kind === "audio")
			.map((sender) => sender.track?.enabled),
	);
	expect(enabled).toEqual([false]);
	await context.close();
});
