import type { ToolDefinition } from "../../tool.ts";
import { deleteSkillTool } from "./delete-skill.ts";
import { listTransfersTool } from "./list-transfers.ts";
import { respondToTransferTool } from "./respond-to-transfer.ts";
import { shareSkillTool } from "./share-skill.ts";
import { transferSkillTool } from "./transfer-skill.ts";
import { unshareSkillTool } from "./unshare-skill.ts";

/** Sharing and governance tools (share, unshare, transfer, delete). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const sharingTools: ToolDefinition<any>[] = [
	shareSkillTool,
	unshareSkillTool,
	transferSkillTool,
	respondToTransferTool,
	listTransfersTool,
	deleteSkillTool,
];
