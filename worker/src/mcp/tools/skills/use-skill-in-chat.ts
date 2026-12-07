import { VersionNumberSchema } from "@skillshare/core/api";
import { z } from "zod";
import { CHAT_CONTENT_CAP_BYTES, getSkillTextFiles } from "../../../services/skills.ts";
import { defineTool } from "../../tool.ts";
import { wrapSkillFiles } from "./untrusted.ts";

export const useSkillInChatTool = defineTool({
	name: "use_skill_in_chat",
	description: "For clients without a filesystem: returns a skill's text files inline so you can follow it in this chat.",
	inputSchema: {
		id: z.string().describe("@handle/skill-name"),
		version: VersionNumberSchema.optional().describe("Default: latest"),
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler({ id, version }, ctx) {
		const result = await getSkillTextFiles(ctx, { id, version });
		const footer = result.omitted.length
			? `Omitted (${result.omitted.length}): ${result.omitted
					.map((file) => `${file.path} (${file.reason === "binary" ? "image" : `over the ${CHAT_CONTENT_CAP_BYTES / 1024} KiB inline limit`})`)
					.join(", ")}.`
			: undefined;
		return {
			content: [{ type: "text", text: wrapSkillFiles(result.id, result.version, result.files, footer) }],
			structuredContent: {
				id: result.id,
				version: result.version,
				included: result.files.map((file) => file.path),
				omitted: result.omitted,
			},
		};
	},
});
