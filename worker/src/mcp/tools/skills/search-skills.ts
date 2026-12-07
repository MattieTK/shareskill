import { SearchScopeSchema } from "@skillshare/core/api";
import { z } from "zod";
import { searchSkills } from "../../../services/skills.ts";
import { defineTool, jsonResult } from "../../tool.ts";

export const searchSkillsTool = defineTool({
	name: "search_skills",
	description: "Find skills you can use: full-text search, or the most recently updated when no query is given.",
	inputSchema: {
		query: z.string().max(200).optional().describe("Words to match in name, description or author handle"),
		scope: SearchScopeSchema.optional().describe("all (default), mine, shared_with_me or company"),
		limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler({ query, scope, limit }, ctx) {
		return jsonResult(await searchSkills(ctx, { q: query, scope, limit }));
	},
});
