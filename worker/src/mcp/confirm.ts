import {
	CLIENT_CAPABILITIES_META_KEY,
	createRequestStateCodec,
	inputRequired,
	inputResponse,
	type InputRequiredResult,
	type RequestStateCodec,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { sha256Hex } from "../auth/crypto.ts";
import { canonicalJson } from "../services/confirmations.ts";
import { ElicitationUnavailableError, type ConfirmOutcome } from "./elicit.ts";

/**
 * In-band confirmations for 2026-07-28 clients (docs/SPEC.md §13.1), using the
 * protocol's multi-round-trip flow instead of a server→client request:
 *
 * 1. A tool calls `ctx.confirm(message)`. With no matching answer on this
 *    request, `confirm` throws `InputRequiredSignal`; the server wiring
 *    returns its `input_required` result (one form elicitation, key
 *    `confirm`, plus a sealed `requestState`) instead of a tool result.
 * 2. The client asks the user and retries the same `tools/call` with
 *    `inputResponses.confirm` and the `requestState` echoed back.
 * 3. On the retry the tool runs again from the top and `confirm(message)`
 *    returns "accept" / "decline", but only if the `requestState` verifies
 *    (HMAC, unexpired, bound to the signed-in user and to `tools/call`) and
 *    names this user, this tool, these exact arguments and this exact
 *    message. Anything else (no state, another call's state, an answer without
 *    state) asks again. A client therefore cannot answer a question the server
 *    did not ask for this exact action.
 *
 * The state is signed, not encrypted: it holds only hashes and the user id.
 * Its HMAC key is derived from COOKIE_ENCRYPTION_KEY with HKDF-SHA256
 * (info `skillshare/mcp-request-state/v1`), so no new secret is needed.
 *
 * Legacy-era (2025) requests are served statelessly, one fresh server per
 * HTTP request, so the server cannot send `elicitation/create` and receive the
 * answer: there `canElicit` is false and tools use the confirmation URL.
 */

export const CONFIRM_INPUT_KEY = "confirm";

/** How long the user has to answer an in-band confirmation. */
export const CONFIRM_STATE_TTL_SECONDS = 15 * 60;

const REQUEST_STATE_KEY_INFO = "skillshare/mcp-request-state/v1";

interface ConfirmState {
	v: 1;
	/** The signed-in user's id. */
	uid: string;
	tool: string;
	/** sha256 of the canonical JSON of the tool's parsed arguments. */
	args: string;
	/** sha256 of the confirmation message. */
	msg: string;
}

function isConfirmState(value: unknown): value is ConfirmState {
	if (!value || typeof value !== "object") return false;
	const state = value as Record<string, unknown>;
	return state.v === 1 && typeof state.uid === "string" && typeof state.tool === "string" && typeof state.args === "string" && typeof state.msg === "string";
}

/** Thrown by `confirm` to end the current round with an `input_required` result. Not an error: the server wiring returns `result`. */
export class InputRequiredSignal extends Error {
	constructor(readonly result: InputRequiredResult) {
		super("Input required from the user");
		this.name = "InputRequiredSignal";
	}
}

const keyCache = new Map<string, Promise<Uint8Array>>();

/** 32-byte HMAC key for `requestState`, HKDF-SHA256 from COOKIE_ENCRYPTION_KEY. */
export function requestStateKey(env: Env): Promise<Uint8Array> {
	const secret = env.COOKIE_ENCRYPTION_KEY;
	if (!secret) return Promise.reject(new Error("COOKIE_ENCRYPTION_KEY is not set"));
	let key = keyCache.get(secret);
	if (!key) {
		key = (async () => {
			const encoder = new TextEncoder();
			const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveBits"]);
			const bits = await crypto.subtle.deriveBits(
				{ name: "HKDF", hash: "SHA-256", salt: encoder.encode("skillshare"), info: encoder.encode(REQUEST_STATE_KEY_INFO) },
				material,
				256,
			);
			return new Uint8Array(bits);
		})();
		keyCache.set(secret, key);
	}
	return key;
}

/** The `requestState` codec for one signed-in user: a state minted for someone else (or another method) never verifies. */
export async function confirmStateCodec(env: Env, userId: string): Promise<RequestStateCodec<ConfirmState>> {
	return createRequestStateCodec<ConfirmState>({
		key: await requestStateKey(env),
		ttlSeconds: CONFIRM_STATE_TTL_SECONDS,
		bind: (ctx) => `${userId}\0${ctx.mcpReq.method}`,
	});
}

/** Whether this (2026-07-28) request declares form elicitation in its client capabilities. */
export function requestDeclaresFormElicitation(ctx: ServerContext): boolean {
	const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
	const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: Record<string, unknown> } | undefined;
	const elicitation = capabilities?.elicitation;
	if (!elicitation || typeof elicitation !== "object") return false;
	// An empty elicitation capability means form mode (spec back-compat); url-only does not.
	return elicitation.form !== undefined || elicitation.url === undefined;
}

export interface ConfirmBinding {
	codec: RequestStateCodec<ConfirmState>;
	userId: string;
	tool: string;
	args: unknown;
}

/** `ToolContext.confirm` for a 2026-07-28 request (see the module comment). */
export async function confirmInBand(ctx: ServerContext, binding: ConfirmBinding, message: string): Promise<ConfirmOutcome> {
	if (!requestDeclaresFormElicitation(ctx)) {
		throw new ElicitationUnavailableError("This request did not declare the elicitation capability (form mode)");
	}
	const expected: ConfirmState = {
		v: 1,
		uid: binding.userId,
		tool: binding.tool,
		args: await sha256Hex(canonicalJson(binding.args ?? {})),
		msg: await sha256Hex(message),
	};
	const state = ctx.mcpReq.requestState<unknown>();
	if (
		isConfirmState(state) &&
		state.uid === expected.uid &&
		state.tool === expected.tool &&
		state.args === expected.args &&
		state.msg === expected.msg
	) {
		const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_INPUT_KEY);
		if (answer.kind === "elicit") return answer.action === "accept" ? "accept" : "decline";
	}
	const requestState = await binding.codec.mint(expected, ctx);
	throw new InputRequiredSignal(
		inputRequired({
			inputRequests: {
				[CONFIRM_INPUT_KEY]: inputRequired.elicit({ message, requestedSchema: { type: "object", properties: {} } }),
			},
			requestState,
		}),
	);
}
