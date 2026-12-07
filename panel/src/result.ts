import type { PanelSnapshot, PendingConfirmation, ToolCall, ToolResultLike } from "./types.ts";

/**
 * Turns a tool result into what the View needs to show. Every write goes
 * through the server's normal tools, so results come in four shapes:
 * - ok: the tool's JSON (`structuredContent`)
 * - confirmation: `{confirmation_required: {confirmation_id, url, message}}`
 * - cancelled: `{cancelled: true, message}` (declined via elicitation or on the page)
 * - error: `isError` with `{error: {code, message}}` text
 */
export type Outcome =
	| { kind: "ok"; data: Record<string, unknown>; message: string }
	| { kind: "confirmation"; confirmation: PendingConfirmation }
	| { kind: "cancelled"; message: string }
	| { kind: "error"; code: string; message: string };

function firstText(result: ToolResultLike): string | undefined {
	for (const item of result.content ?? []) {
		if (item && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string") {
			return (item as { text: string }).text;
		}
	}
	return undefined;
}

function parseJson(text: string | undefined): unknown {
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The structured body of a result: `structuredContent`, else the first text item parsed as JSON. */
export function resultBody(result: ToolResultLike): Record<string, unknown> | undefined {
	if (isRecord(result.structuredContent)) return result.structuredContent;
	const parsed = parseJson(firstText(result));
	return isRecord(parsed) ? parsed : undefined;
}

export function confirmationOf(body: Record<string, unknown> | undefined): PendingConfirmation | undefined {
	const raw = body?.confirmation_required;
	if (!isRecord(raw)) return undefined;
	const confirmation_id = str(raw.confirmation_id);
	const url = str(raw.url);
	const message = str(raw.message);
	if (!confirmation_id || !url || !message) return undefined;
	return { confirmation_id, url, message };
}

export function classifyResult(call: ToolCall, result: ToolResultLike): Outcome {
	if (result.isError) {
		const text = firstText(result);
		const parsed = parseJson(text);
		const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
		return {
			kind: "error",
			code: str(error?.code) ?? "error",
			message: str(error?.message) ?? str(text) ?? "Something went wrong.",
		};
	}
	const body = resultBody(result);
	if (!body) return { kind: "error", code: "bad_result", message: "The server returned an unexpected result." };
	const confirmation = confirmationOf(body);
	if (confirmation) return { kind: "confirmation", confirmation };
	if (body.cancelled === true) return { kind: "cancelled", message: str(body.message) ?? "Cancelled: nothing was changed." };
	return { kind: "ok", data: body, message: successMessage(call, body) };
}

/** An exception from the bridge (host refused, transport closed, timeout). */
export function errorOutcome(error: unknown): Outcome {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "The request failed.";
	return { kind: "error", code: "bridge_error", message };
}

const INVITE_NOTES: Record<string, (email: string) => string> = {
	sent: (email) => `Invite email sent to ${email} (not signed up yet).`,
	rate_limited_recipient: (email) => `${email} was invited recently, so no new invite was sent.`,
	rate_limited_sender: (email) => `Daily invite limit reached: no invite sent to ${email}. They still get access when they sign up.`,
	skipped_private: (email) => `No invite sent to ${email} while the skill is private.`,
	failed: (email) => `The invite email to ${email} could not be sent. They still get access when they sign up.`,
};

/** A short, human summary of a successful write. */
export function successMessage(call: ToolCall, data: Record<string, unknown>): string {
	switch (call.name) {
		case "share_skill": {
			const parts: string[] = [];
			const effect = str(data.effect);
			if (effect) parts.push(effect);
			const status = isRecord(data.invite_status) ? data.invite_status : {};
			for (const [email, value] of Object.entries(status)) {
				const note = typeof value === "string" ? INVITE_NOTES[value] : undefined;
				if (note) parts.push(note(email));
			}
			return parts.join(" ") || "Sharing updated.";
		}
		case "unshare_skill":
			return str(data.effect) ?? "Removed.";
		case "set_skill_listed": {
			const message = str(data.effect) ?? str(data.message);
			if (message) return message;
			return call.arguments.listed ? "Added to your MCP skill list." : "Removed from your MCP skill list.";
		}
		default:
			return str(data.message) ?? "Done.";
	}
}

/** The same call again, with the confirmation the user just gave in the browser. */
export function withConfirmation(call: ToolCall, confirmation: PendingConfirmation): ToolCall {
	return { name: call.name, arguments: { ...call.arguments, confirmation_id: confirmation.confirmation_id } };
}

/** Accepts a snapshot-shaped value (from `open_control_panel` or `panel_snapshot`). */
export function asSnapshot(value: unknown): PanelSnapshot | undefined {
	if (!isRecord(value)) return undefined;
	if (!isRecord(value.me) || !Array.isArray(value.my_skills) || !Array.isArray(value.available_skills) || !isRecord(value.transfers)) {
		return undefined;
	}
	const transfers = value.transfers;
	if (!Array.isArray(transfers.incoming) || !Array.isArray(transfers.outgoing)) return undefined;
	return value as unknown as PanelSnapshot;
}

/** Splits "a@x.com, b@x.com c@x.com" into normalized addresses; returns the ones that don't look like emails separately. */
export function parseEmails(input: string): { emails: string[]; invalid: string[] } {
	const parts = input
		.split(/[\s,;]+/)
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
	const emails: string[] = [];
	const invalid: string[] = [];
	for (const part of parts) {
		if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(part)) {
			if (!emails.includes(part)) emails.push(part);
		} else invalid.push(part);
	}
	return { emails, invalid };
}
