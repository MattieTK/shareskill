import { defineTool } from "../../tool.ts";
import { CONTROL_PANEL_URI } from "./meta.ts";
import { buildPanelSnapshot, snapshotSummary } from "./snapshot.ts";

/**
 * Opens the control panel (MCP Apps). Hosts that support MCP Apps render
 * `ui://shareskill/control-panel` with this result; others get the summary.
 */
export const openControlPanelTool = defineTool({
	name: "open_control_panel",
	description: "Open shareskill's control panel to manage your skills, sharing and skill list.",
	inputSchema: {},
	annotations: { readOnlyHint: true, openWorldHint: false },
	meta: {
		ui: { resourceUri: CONTROL_PANEL_URI, visibility: ["model", "app"] },
		// Legacy key some older MCP Apps hosts still read.
		"ui/resourceUri": CONTROL_PANEL_URI,
	},
	async handler(_args, ctx) {
		const snapshot = await buildPanelSnapshot(ctx);
		return {
			structuredContent: snapshot as unknown as Record<string, unknown>,
			content: [{ type: "text", text: snapshotSummary(snapshot) }],
		};
	},
});
