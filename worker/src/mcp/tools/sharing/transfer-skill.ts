import { TransferRequestSchema } from "@skillshare/core/api";
import { z } from "zod";
import { transferSkill } from "../../../services/transfers.ts";
import { defineTool } from "../../tool.ts";
import { elicitFor, governanceResult } from "./result.ts";

export const transferSkillTool = defineTool({
	name: "transfer_skill",
	description:
		"Offer ownership of a skill you own to a colleague (company email). Needs the user's confirmation; the recipient must then accept " +
		"(respond_to_transfer). The skill id stays the same.",
	inputSchema: {
		id: z.string().describe("Skill id, @handle/skill-name"),
		to_email: TransferRequestSchema.shape.to_email.describe("Recipient's company email"),
		confirmation_id: TransferRequestSchema.shape.confirmation_id.describe("From a previous confirmation_required response, after the user confirmed"),
	},
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
	async handler({ id, to_email, confirmation_id }, ctx) {
		return governanceResult("transfer_skill", await transferSkill(ctx, { id, to_email, confirmation_id, elicit: elicitFor(ctx) }));
	},
});
