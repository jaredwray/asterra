import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The shell tests run in jsdom with a fake of the Rust commands. The Rust core has its own tests (cargo test).
export default defineConfig({
	plugins: [react()],
	test: {
		name: "client-shell",
		include: ["shell/test/**/*.test.tsx"],
		environment: "jsdom",
	},
});
