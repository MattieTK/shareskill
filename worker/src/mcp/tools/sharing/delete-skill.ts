import { DeleteSkillRequestSchema } from "@skillshare/core/api";
import { z } from "zod";
import { deleteSkill } from "../../../services/deletion.ts";
import { defineTool } from "../../tool.ts";
import { elicitFor, governanceResult } from "./result.ts";

export const deleteSkillTool = defineTool({
	name: "delete_skill",
	description:
		"Delete a skill you own from skillshare (all versions). Needs the user's confirmation. Copies already installed on people's machines are not removed.",
	inputSchema: {
		id: z.string().describe("Skill id, @handle/skill-name"),
		confirmation_id: DeleteSkillRequestSchema.shape.confirmation_id.describe("From a previous confirmation_required response, after the user confirmed"),
	},
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
	async handler({ id, confirmation_id }, ctx) {
		return governanceResult("delete_skill", await deleteSkill(ctx, { id, confirmation_id, elicit: elicitFor(ctx) }));
	},
});
