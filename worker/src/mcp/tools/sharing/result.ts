import type { CallToolResult } from "@modelcontextprotocol/server";
import { isConfirmationRequiredResult, type Elicit } from "../../../services/sharing.ts";
import { jsonResult, type ToolContext } from "../../tool.ts";

/** Elicitation hook for services, when the connected client supports it (the service falls back to the URL flow). */
export function elicitFor(ctx: ToolContext): Elicit | undefined {
	return ctx.canElicit ? (message) => ctx.confirm(message) : undefined;
}

/**
 * Formats a governance service result. For the confirmation-URL flow the text
 * tells the agent exactly what to do next; structured content keeps
 * `{confirmation_required}` (the REST shape).
 */
export function governanceResult(tool: string, result: object): CallToolResult {
	if (isConfirmationRequiredResult(result)) {
		const { confirmation_id, url, message } = result.confirmation_required;
		const next_step =
			`The user must confirm this in a browser. Show them this URL and ask them to open it, sign in and press Confirm: ${url}\n` +
			`Pressing Confirm on that page completes the action right away — you do not need to call ${tool} again. ` +
			`It expires in 15 minutes. Do not open the URL yourself. (Reference confirmation_id: "${confirmation_id}".)`;
		return {
			structuredContent: { ...result, next_step },
			content: [{ type: "text", text: `Confirmation required: ${message}\n\n${next_step}` }],
		};
	}
	return jsonResult(result);
}
