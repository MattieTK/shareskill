import type { ToolDefinition } from "../../tool.ts";
import { openControlPanelTool } from "./open-control-panel.ts";
import { panelSnapshotTool } from "./panel-snapshot.ts";

/** MCP Apps control panel tools (docs/SPEC.md §14.1): open_control_panel, panel_snapshot. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const panelTools: ToolDefinition<any>[] = [openControlPanelTool, panelSnapshotTool];
