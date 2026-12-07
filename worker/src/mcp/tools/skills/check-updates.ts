import { CheckUpdatesRequestSchema } from "@skillshare/core/api";
import { checkUpdates } from "../../../services/updates.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const checkUpdatesTool = defineTool({
	name: "check_updates",
	description: "Given installed skills and versions, list newer versions with changelogs and a file-level diff.",
	inputSchema: {
		installed: CheckUpdatesRequestSchema.shape.installed.describe("[{id: '@handle/name', version}]"),
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler({ installed }, ctx) {
		return jsonResult(await checkUpdates(ctx, { installed }));
	},
});
