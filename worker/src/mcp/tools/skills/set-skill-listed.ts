import { z } from "zod";
import { setSkillListed } from "../../../services/skill-list.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const setSkillListedTool = defineTool({
	name: "set_skill_listed",
	description:
		"Add or remove a skill from the user's MCP skill list and control version pinning. Colleagues' skills pin on add; pass `version` to approve an update or `auto_update: true` to track latest.",
	inputSchema: {
		id: z.string().describe("@handle/skill-name of a skill you can see"),
		listed: z.boolean().describe("true to add/keep it in the list, false to remove it"),
		version: z.number().int().positive().optional().describe("Pin the MCP-served copy to this published version (e.g. to approve an update)"),
		auto_update: z.boolean().optional().describe("true to track the latest version automatically over MCP; false to pin"),
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	async handler({ id, listed, version, auto_update }, ctx) {
		return jsonResult(await setSkillListed(ctx, { id, listed, version, auto_update }));
	},
});
