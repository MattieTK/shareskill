import html from "../../../../panel/dist/control-panel.html?raw";
import { CONTROL_PANEL_URI, MCP_APP_MIME_TYPE } from "../tools/panel/meta.ts";
import type { ResourceDefinition } from "./index.ts";

/**
 * The control panel View (docs/SPEC.md §14): one self-contained HTML file
 * built by the `@shareskill/panel` package (`pnpm --filter @shareskill/panel
 * build` → panel/dist/control-panel.html) and inlined here at build time.
 *
 * CSP: no external domains at all. The View talks only to the host over
 * postMessage; tool calls go through the host to this server.
 */
export const CONTROL_PANEL_UI_META = {
	ui: {
		csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
		prefersBorder: true,
	},
} as const;

export const controlPanelResource: ResourceDefinition = {
	uri: CONTROL_PANEL_URI,
	name: "shareskill control panel",
	description: "Manage your skills, sharing, MCP skill list and transfers.",
	mimeType: MCP_APP_MIME_TYPE,
	meta: CONTROL_PANEL_UI_META,
	async read() {
		return { text: html };
	},
};
