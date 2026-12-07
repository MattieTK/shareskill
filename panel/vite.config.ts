/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Builds the control panel View (docs/SPEC.md §14.2) into ONE self-contained
 * file, dist/control-panel.html: every script and style inlined, no external
 * fetches, so it runs under the resource CSP (no connect/resource domains).
 * The Worker imports that file as a string (`?raw`).
 */
export default defineConfig({
	oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
	build: {
		outDir: "dist",
		emptyOutDir: true,
		target: "es2022",
		// The whole View is one HTML file, so everything is inlined.
		assetsInlineLimit: Number.MAX_SAFE_INTEGER,
		cssCodeSplit: false,
		modulePreload: false,
		reportCompressedSize: true,
		rolldownOptions: { input: "control-panel.html" },
	},
	plugins: [viteSingleFile({ removeViteModuleLoader: true })],
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
	},
});
