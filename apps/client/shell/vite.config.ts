import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The shell is the local UI of the app. Tauri serves `dist` (tauri.conf.json frontendDist). It never loads a
// remote URL. The workspaces open in windows of their own.
export default defineConfig({
	root: "shell",
	plugins: [react()],
	clearScreen: false,
	build: {
		outDir: "dist",
		emptyOutDir: true,
		target: "es2022",
	},
	server: {
		port: 1421,
		strictPort: true,
	},
});
