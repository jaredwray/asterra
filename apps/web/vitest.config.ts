import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The components of the web app that need the DOM, in jsdom with axe. The pure modules run in the root project
// "web" (node).
export default defineConfig({
	plugins: [react()],
	test: {
		name: "web-dom",
		include: ["test/**/*.test.tsx"],
		environment: "jsdom",
	},
});
