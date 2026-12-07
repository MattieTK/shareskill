import { UnshareRequestSchema } from "@shareskill/core/api";
import { z } from "zod";
import { unshareSkill } from "../../../services/sharing.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const unshareSkillTool = defineTool({
	name: "unshare_skill",
	description: "Stop sharing a skill you own with the given emails (removes their grants). Does not change visibility.",
	inputSchema: {
		id: z.string().describe("Skill id, @handle/skill-name"),
		emails: UnshareRequestSchema.shape.emails.describe("Emails to remove"),
	},
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
	async handler({ id, emails }, ctx) {
		return jsonResult(await unshareSkill(ctx, { id, emails }));
	},
});
