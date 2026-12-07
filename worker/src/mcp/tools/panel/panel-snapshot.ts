import { defineTool, jsonResult } from "../../tool.ts";
import { buildPanelSnapshot } from "./snapshot.ts";

/**
 * Read-only data for the control panel View. App-only (`visibility: ["app"]`)
 * so hosts keep it out of the model's tool list; that is UX, not security:
 * it returns only the caller's own data and skills they can see.
 */
export const panelSnapshotTool = defineTool({
	name: "panel_snapshot",
	description: "Data for the skillshare control panel UI: your skills and sharing, your MCP skill list, and transfers.",
	inputSchema: {},
	annotations: { readOnlyHint: true, openWorldHint: false },
	meta: { ui: { visibility: ["app"] } },
	async handler(_args, ctx) {
		return jsonResult(await buildPanelSnapshot(ctx));
	},
});
