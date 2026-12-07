import type { ToolDefinition } from "../../tool.ts";
import { checkUpdatesTool } from "./check-updates.ts";
import { finalizeUploadTool } from "./finalize-upload.ts";
import { getSkillTool } from "./get-skill.ts";
import { installSkillTool } from "./install-skill.ts";
import { publishSkillTool } from "./publish-skill.ts";
import { searchSkillsTool } from "./search-skills.ts";
import { setSkillListedTool } from "./set-skill-listed.ts";
import { setupShareskillTool } from "./setup-shareskill.ts";
import { skillStatsTool } from "./skill-stats.ts";
import { useSkillInChatTool } from "./use-skill-in-chat.ts";

/** Skill lifecycle tools (search, get, use in chat, install, publish, updates, stats, MCP skill list, setting up the shareskill skill). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const skillTools: ToolDefinition<any>[] = [
	searchSkillsTool,
	getSkillTool,
	useSkillInChatTool,
	installSkillTool,
	publishSkillTool,
	finalizeUploadTool,
	checkUpdatesTool,
	skillStatsTool,
	setSkillListedTool,
	setupShareskillTool,
];
