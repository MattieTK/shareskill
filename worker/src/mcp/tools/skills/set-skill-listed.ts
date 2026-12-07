import { z } from "zod";
import { setSkillListed } from "../../../services/skill-list.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const setSkillListedTool = defineTool({
	name: "set_skill_listed",
	description:
		"Control whether a skill appears in the user's MCP skill list, which clients that support MCP skills (e.g. Claude Code, claude.ai) offer as native skills. " +
		"Their own skills and skills shared with them by email are listed by default; company-wide skills of others only once added.",
	inputSchema: {
		id: z.string().describe("@handle/skill-name of a skill you can see"),
		listed: z.boolean().describe("true to add it to the list, false to remove it"),
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	async handler({ id, listed }, ctx) {
		return jsonResult(await setSkillListed(ctx, { id, listed }));
	},
});
