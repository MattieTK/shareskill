import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { AppContext } from "../context.ts";
import { toAppError } from "../errors.ts";
import type { ConfirmOutcome } from "./elicit.ts";

/**
 * What a tool handler gets besides its parsed arguments: the AppContext
 * (`env`, `user`, `db`, so it can call services) plus MCP-session extras.
 */
export interface ToolContext extends AppContext {
	/**
	 * True when the user can be asked in-band: a 2026-07-28 `tools/call` whose
	 * client capabilities declare form elicitation. Always false for legacy
	 * (2025-era) requests, which are served statelessly.
	 */
	readonly canElicit: boolean;
	/**
	 * Asks the user a yes/no question in-band and resolves to "accept" or
	 * "decline" (cancel/dismiss counts as decline). Throws
	 * `ElicitationUnavailableError` when the client can't be asked; check
	 * `canElicit` first and use the confirmation-URL flow otherwise.
	 *
	 * On 2026-07-28 requests this is the multi-round-trip flow
	 * (src/mcp/confirm.ts): the first call ends the tool call with an
	 * `input_required` result (by throwing a signal the server wiring catches)
	 * and the client retries it with the answer, so the handler runs again from
	 * the top. Do the confirmation before any side effect that must not be
	 * repeated, and don't catch errors you don't recognise around it.
	 */
	confirm(message: string, options?: { timeoutMs?: number }): Promise<ConfirmOutcome>;
	/** Raw MCP request extras (abort signal, request id; no session id: the server is stateless) for advanced use. */
	readonly mcp: { signal: AbortSignal; requestId: string | number; sessionId?: string };
}

export type ToolShape = z.ZodRawShape;

export interface ToolDefinition<Shape extends ToolShape = ToolShape> {
	/** snake_case tool name (docs/SPEC.md §9.1). */
	name: string;
	/** Concise, model-facing description. */
	description: string;
	/** zod raw shape of the arguments, e.g. `{ id: z.string(), version: z.number().int().optional() }`. */
	inputSchema: Shape;
	annotations?: ToolAnnotations;
	/**
	 * Passed through as the tool's `_meta` (docs/SPEC.md §13.1). MCP Apps uses
	 * `{ ui: { resourceUri, visibility } }`. App-only visibility is UX, not a
	 * security boundary: handlers must not trust the caller more because of it.
	 */
	meta?: Record<string, unknown>;
	handler(args: z.infer<z.ZodObject<Shape>>, ctx: ToolContext): Promise<CallToolResult>;
}

/**
 * Declares a tool. One tool per file under src/mcp/tools/, registered in
 * src/mcp/tools/index.ts:
 *
 *   export const getSkill = defineTool({
 *     name: "get_skill",
 *     description: "Metadata, manifest and SKILL.md of a skill you can see.",
 *     inputSchema: { id: z.string(), version: z.number().int().optional() },
 *     annotations: { readOnlyHint: true },
 *     async handler({ id, version }, ctx) {
 *       return jsonResult(await getSkillService(ctx, { id, version }));
 *     },
 *   });
 *
 * Throwing (e.g. an AppError from a service) is fine: the registry turns it
 * into an `isError` result with `{error: {code, message, details?}}`.
 */
export function defineTool<Shape extends ToolShape>(definition: ToolDefinition<Shape>): ToolDefinition<Shape> {
	return definition;
}

/** Plain-text result. */
export function textResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }] };
}

/**
 * JSON result: the object as `structuredContent` plus a pretty-printed text
 * copy for clients that only read `content`.
 */
export function jsonResult(value: Record<string, unknown> | object): CallToolResult {
	return {
		structuredContent: value as Record<string, unknown>,
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
	};
}

/** Error result in the same `{error: {...}}` shape as the REST API. */
export function errorResult(error: unknown): CallToolResult {
	const body = toAppError(error).toBody();
	return { isError: true, content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
}
