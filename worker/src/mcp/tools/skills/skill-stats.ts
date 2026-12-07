import { z } from "zod";
import { listSkillStats, skillStats } from "../../../services/installs.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const skillStatsTool = defineTool({
	name: "skill_stats",
	description: "Install counts (total, by version, by client) for a skill you own, or for all your skills when id is omitted.",
	inputSchema: {
		id: z.string().optional().describe("@handle/skill-name"),
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler({ id }, ctx) {
		return jsonResult(id ? await skillStats(ctx, { id }) : await listSkillStats(ctx));
	},
});
