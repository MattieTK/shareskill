import type { ToolDefinition } from "../tool.ts";
import { panelTools } from "./panel/index.ts";
import { sharingTools } from "./sharing/index.ts";
import { skillTools } from "./skills/index.ts";
import { whoami } from "./whoami.ts";

/**
 * Every MCP tool, in the order clients list them. Add a file per tool under
 * src/mcp/tools/ (see `defineTool` in src/mcp/tool.ts) and append it here.
 * Keep the list short (docs/SPEC.md §9.1).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const tools: ToolDefinition<any>[] = [whoami, ...skillTools, ...sharingTools, ...panelTools];
