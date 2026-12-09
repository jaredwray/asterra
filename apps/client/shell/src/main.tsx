import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { tauriNative } from "./native.ts";
import "./styles.css";

const root = document.getElementById("root");
if (root) {
	createRoot(root).render(
		<StrictMode>
			<App native={tauriNative()} />
		</StrictMode>,
	);
}
