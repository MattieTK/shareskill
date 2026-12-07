import { VersionNumberSchema } from "@skillshare/core/api";
import { z } from "zod";
import { getSkill } from "../../../services/skills.ts";
import { defineTool, jsonResult } from "../../tool.ts";
import { wrapSkillContent } from "./untrusted.ts";

export const getSkillTool = defineTool({
	name: "get_skill",
	description: "A skill's metadata, frontmatter, file manifest, SKILL.md and version list.",
	inputSchema: {
		id: z.string().describe("@handle/skill-name"),
		version: VersionNumberSchema.optional().describe("Default: latest"),
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler({ id, version }, ctx) {
		const detail = await getSkill(ctx, { id, version });
		return jsonResult({ ...detail, skill_md: wrapSkillContent(detail.id, detail.version, detail.skill_md) });
	},
});
