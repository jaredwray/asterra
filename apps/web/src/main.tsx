import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { followAppearance } from "./lib/appearance.ts";
import { removeOfflineLeftovers } from "./offline/mode.ts";

// The appearance applies before the first render, so the page does not show the wrong colors first.
followAppearance();

// In a browser, and in the app while offline mode is off, no service worker of offline mode belongs on the device.
void removeOfflineLeftovers();

const root = document.getElementById("root");
if (!root) throw new Error("The page has no #root element");

createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
