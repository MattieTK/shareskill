import { RespondTransferRequestSchema } from "@skillshare/core/api";
import { z } from "zod";
import { respondToTransfer } from "../../../services/transfers.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const respondToTransferTool = defineTool({
	name: "respond_to_transfer",
	description:
		"Accept or decline a skill ownership transfer offered to you (ids from list_transfers). Accepting makes you the owner. " +
		"The sender can call it with accept=false to cancel their own transfer. Only do this on the user's explicit instruction.",
	inputSchema: {
		transfer_id: z.string(),
		accept: RespondTransferRequestSchema.shape.accept,
	},
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	async handler({ transfer_id, accept }, ctx) {
		return jsonResult(await respondToTransfer(ctx, { transfer_id, accept }));
	},
});
