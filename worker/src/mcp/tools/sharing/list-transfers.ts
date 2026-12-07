import { listTransfers } from "../../../services/transfers.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const listTransfersTool = defineTool({
	name: "list_transfers",
	description: "Skill ownership transfers offered to you (incoming) or by you (outgoing), open ones first.",
	inputSchema: {},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler(_args, ctx) {
		return jsonResult(await listTransfers(ctx));
	},
});
