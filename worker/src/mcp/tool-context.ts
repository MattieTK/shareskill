import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { AppError } from "../errors.ts";
import { ElicitationUnavailableError } from "./elicit.ts";
import { errorResult, type ToolContext, type ToolDefinition } from "./tool.ts";

/**
 * Running a tool handler outside the MCP server wiring (src/mcp/server.ts),
 * for callers that have a signed-in user but no MCP client: the account
 * page's control panel host (`POST /account/tools/call`, src/web/routes/account.ts).
 *
 * The ToolContext is the one a legacy-era MCP request gets: `canElicit` is
 * false and `confirm` throws, so every action that needs confirmation returns
 * `confirmation_required` with a `/confirm/<token>` URL, exactly as for an MCP
 * client without elicitation. Nothing here can skip a confirmation.
 */
export function urlConfirmationToolContext(app: AppContext, request: { signal: AbortSignal; requestId: string | number }): ToolContext {
	return {
		...app,
		canElicit: false,
		confirm: async () => {
			throw new ElicitationUnavailableError("This caller can't be asked in-band; use the confirmation URL");
		},
		mcp: { signal: request.signal, requestId: request.requestId },
	};
}

/**
 * Validates `rawArgs` against the tool's input schema (as the MCP SDK does
 * before calling a registered tool) and runs the handler. Errors become an
 * `isError` result with the same `{error: {code, message, details?}}` body as
 * over MCP.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function runToolHandler(tool: ToolDefinition<any>, rawArgs: unknown, ctx: ToolContext): Promise<CallToolResult> {
	const parsed = z.object(tool.inputSchema).safeParse(rawArgs ?? {});
	if (!parsed.success) {
		const details = parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
		return errorResult(new AppError("invalid_request", `Invalid arguments for ${tool.name}`, { details }));
	}
	try {
		return await tool.handler(parsed.data, ctx);
	} catch (error) {
		return errorResult(error);
	}
}
