import type { ToolContext } from "../tool.ts";
import { controlPanelResource } from "./control-panel.ts";

/**
 * Static MCP resources (docs/SPEC.md §13.1), e.g. the MCP Apps control panel
 * UI (`ui://shareskill/control-panel`, §14.1). The server wiring registers
 * every entry; add new ones here.
 */
export interface ResourceDefinition {
	uri: string;
	name: string;
	description?: string;
	mimeType: string;
	/** Passed through as the resource's `_meta` (e.g. `{ ui: { csp: {...} } }`). */
	meta?: Record<string, unknown>;
	/** Returns the resource contents. Runs with the signed-in user's context. */
	read(ctx: ToolContext): Promise<{ text: string } | { blob: string }>;
}

export const resources: ResourceDefinition[] = [controlPanelResource];
