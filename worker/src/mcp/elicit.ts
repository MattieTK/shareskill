/**
 * Confirmation outcome types shared by the MCP layer and the services
 * (docs/SPEC.md §9.1 "Confirmation flow"). How `ToolContext.confirm` asks the
 * user lives in src/mcp/confirm.ts.
 */

export type ConfirmOutcome = "accept" | "decline";

/**
 * Thrown by `ToolContext.confirm` when the client can't be asked in-band (no
 * form elicitation on this request, e.g. every legacy-era request). Callers
 * fall back to the confirmation-URL flow.
 */
export class ElicitationUnavailableError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "ElicitationUnavailableError";
	}
}
