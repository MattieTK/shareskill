import type { ConfirmationStatus as CoreConfirmationStatus, ConfirmationStatusResponse } from "@shareskill/core/api";
import { audit } from "../audit.ts";
import { randomToken, sha256Base64Url, sha256Hex } from "../auth/crypto.ts";
import type { AppContext } from "../context.ts";
import { first, nowIso, run, type ConfirmationRow } from "../db.ts";
import { AppError } from "../errors.ts";
import { ElicitationUnavailableError, type ConfirmOutcome } from "../mcp/elicit.ts";

/**
 * Human confirmation for sensitive actions (docs/SPEC.md §9.1 "Confirmation flow").
 * Other services call `requireConfirmation` and must not reimplement the flow.
 *
 * Actions: "share.company" | "skill.delete" | "transfer.send" | "publish.ack_findings".
 *
 * ## Design (no schema change; uses `confirmations` from 0001)
 *
 * - The **token** in the `/confirm/<token>` URL is 32 random bytes (base64url).
 * - The **confirmation_id** the caller passes back is a one-way hash of the
 *   token: `id = sha256b64url("shareskill:confirmation-id:" + token)`.
 * - The row's primary key is a hash of the id:
 *   `token_hash = sha256hex("shareskill:confirmation-row:" + id)`.
 *   So the token is never stored, the id finds the row with a PK lookup (status
 *   polling, retries), and knowing the id does not give the token (the confirm
 *   page only accepts the token).
 * - `payload_json` holds an envelope: `{v, message, payload, state, decided_at}`
 *   where `payload` is the canonical payload (keys sorted recursively) and
 *   `state` is "pending" | "confirmed" | "cancelled". `used_at` marks it consumed.
 *   State changes are compare-and-swap updates on the whole `payload_json` text.
 */
export type ConfirmationAction = "share.company" | "skill.delete" | "transfer.send" | "publish.ack_findings";

export interface ConfirmationRequest {
	action: ConfirmationAction;
	/** Exactly what will happen, shown verbatim on the elicitation prompt / confirm page. */
	message: string;
	/**
	 * Canonical description of the action's parameters (skill id, emails, finding ids, upload id...).
	 * A confirmation is only valid for an identical action + payload by the same user.
	 * Object key order does not matter; array order does (sort arrays yourself).
	 */
	payload: Record<string, unknown>;
	/** Set when the caller is re-trying with a confirmation from the URL flow. */
	confirmationId?: string;
	/**
	 * MCP elicitation, when the caller is an MCP tool and the client supports it.
	 * REST callers (the CLI) leave this undefined and always get the URL flow.
	 */
	elicit?: (message: string) => Promise<ConfirmOutcome>;
}

export type ConfirmationResult =
	| { status: "confirmed" }
	| { status: "declined" }
	| { status: "required"; confirmation_required: { confirmation_id: string; url: string; message: string } };

/** How long a URL-flow confirmation stays valid. */
export const CONFIRMATION_TTL_MS = 15 * 60_000;
/** Pending confirmations a user may have open at once (abuse guard). */
const MAX_PENDING_PER_USER = 25;

export type ConfirmationState = "pending" | "confirmed" | "cancelled";
/** Status as reported to the CLI (`ConfirmationStatusSchema` in @shareskill/core/api). */
export type ConfirmationStatus = CoreConfirmationStatus;

export interface ConfirmationEnvelope {
	v: 1;
	message: string;
	payload: unknown;
	state: ConfirmationState;
	decided_at: string | null;
	/** Result returned when the browser confirm page executed the action directly. */
	executed_result?: unknown;
	/** Set once a polling caller (CLI or panel) has collected `executed_result`. */
	result_collected_at?: string | null;
}

/** A confirmation row with its envelope decoded. */
export interface LoadedConfirmation {
	row: ConfirmationRow;
	envelope: ConfirmationEnvelope;
	status: ConfirmationStatus;
}

const ACTION_LABELS: Record<ConfirmationAction, string> = {
	"share.company": "Share a skill with the whole company",
	"skill.delete": "Delete a skill",
	"transfer.send": "Transfer ownership of a skill",
	"publish.ack_findings": "Publish despite secret-scan findings",
};

export function actionLabel(action: string): string {
	return ACTION_LABELS[action as ConfirmationAction] ?? action;
}

// ---------------------------------------------------------------------------
// Hashing and encoding

/** Recursively sorts object keys and drops `undefined`, so equal payloads serialize identically. */
export function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonicalize(item)));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const item = (value as Record<string, unknown>)[key];
			if (item !== undefined) out[key] = canonicalize(item);
		}
		return out;
	}
	return value;
}

export function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalize(value));
}

export function confirmationIdForToken(token: string): Promise<string> {
	return sha256Base64Url(`shareskill:confirmation-id:${token}`);
}

export function rowKeyForConfirmationId(confirmationId: string): Promise<string> {
	return sha256Hex(`shareskill:confirmation-row:${confirmationId}`);
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Tokens and ids are both 43-char base64url (32 bytes); anything else is rejected before hashing. */
export function isWellFormedToken(value: string): boolean {
	return TOKEN_SHAPE.test(value);
}

function parseEnvelope(json: string): ConfirmationEnvelope | null {
	try {
		const parsed = JSON.parse(json) as ConfirmationEnvelope;
		if (parsed && parsed.v === 1 && typeof parsed.message === "string") return parsed;
	} catch {
		// fall through
	}
	return null;
}

function statusOf(row: ConfirmationRow, envelope: ConfirmationEnvelope, now = nowIso()): ConfirmationStatus {
	if (row.used_at) return "used";
	if (envelope.state === "cancelled") return "cancelled";
	if (row.expires_at <= now) return "expired";
	return envelope.state;
}

async function loadByRowKey(ctx: AppContext, tokenHash: string): Promise<LoadedConfirmation | null> {
	const row = await first<ConfirmationRow>(ctx.db, "SELECT * FROM confirmations WHERE token_hash = ?", tokenHash);
	if (!row) return null;
	const envelope = parseEnvelope(row.payload_json);
	if (!envelope) return null;
	return { row, envelope, status: statusOf(row, envelope) };
}

/** Looks up a confirmation by its id (any user); null if unknown or malformed. */
export async function loadConfirmationById(ctx: AppContext, confirmationId: string): Promise<LoadedConfirmation | null> {
	if (!isWellFormedToken(confirmationId)) return null;
	return loadByRowKey(ctx, await rowKeyForConfirmationId(confirmationId));
}

/** Looks up a confirmation by the secret URL token (any user); null if unknown or malformed. */
export async function loadConfirmationByToken(ctx: AppContext, token: string): Promise<LoadedConfirmation | null> {
	if (!isWellFormedToken(token)) return null;
	return loadByRowKey(ctx, await rowKeyForConfirmationId(await confirmationIdForToken(token)));
}

// ---------------------------------------------------------------------------
// The flow

/**
 * Resolves a confirmation: a `confirmationId` from the URL flow if given (must
 * be confirmed in the browser, unused, unexpired, same user/action/payload; it
 * is marked used atomically), else elicitation if available, else creates a
 * new pending confirmation and returns its URL.
 *
 * Errors (AppError): `not_found` (unknown id or another user's),
 * `invalid_request` (different action/payload), `confirmation_required` (not
 * confirmed in the browser yet), `conflict` (already used), `gone` (expired).
 * A confirmation the user cancelled on the page resolves to `declined`.
 */
export async function requireConfirmation(ctx: AppContext, request: ConfirmationRequest): Promise<ConfirmationResult> {
	const payloadJson = canonicalJson(request.payload);

	if (request.confirmationId !== undefined) {
		return consumeConfirmation(ctx, request.confirmationId, request.action, payloadJson);
	}

	if (request.elicit) {
		try {
			const outcome = await request.elicit(request.message);
			const accepted = outcome === "accept";
			await audit(ctx, accepted ? "confirmation.confirmed" : "confirmation.cancelled", {
				detail: { action: request.action, via: "elicitation" },
			});
			return accepted ? { status: "confirmed" } : { status: "declined" };
		} catch (error) {
			if (!(error instanceof ElicitationUnavailableError)) throw error;
			// Fall through to the URL flow.
		}
	}

	return createPendingConfirmation(ctx, request.action, request.message, payloadJson);
}

async function createPendingConfirmation(
	ctx: AppContext,
	action: ConfirmationAction,
	message: string,
	payloadJson: string,
): Promise<ConfirmationResult> {
	const now = new Date();
	const nowText = nowIso(now);

	// Housekeeping: drop this user's confirmations that expired over a day ago.
	await run(ctx.db, "DELETE FROM confirmations WHERE user_id = ? AND expires_at < ?", ctx.user.id, nowIso(new Date(now.getTime() - 86_400_000)));

	const pending = await first<{ n: number }>(
		ctx.db,
		"SELECT COUNT(*) AS n FROM confirmations WHERE user_id = ? AND used_at IS NULL AND expires_at > ?",
		ctx.user.id,
		nowText,
	);
	if ((pending?.n ?? 0) >= MAX_PENDING_PER_USER) {
		throw new AppError("rate_limited", "Too many confirmations are waiting. Confirm or cancel the open ones, or wait 15 minutes.");
	}

	const token = randomToken(32);
	const confirmationId = await confirmationIdForToken(token);
	const envelope: ConfirmationEnvelope = { v: 1, message, payload: JSON.parse(payloadJson), state: "pending", decided_at: null };
	const expiresAt = nowIso(new Date(now.getTime() + CONFIRMATION_TTL_MS));
	await run(
		ctx.db,
		"INSERT INTO confirmations (token_hash, user_id, action, payload_json, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
		await rowKeyForConfirmationId(confirmationId),
		ctx.user.id,
		action,
		JSON.stringify(envelope),
		nowText,
		expiresAt,
	);
	await audit(ctx, "confirmation.created", { detail: { action, confirmation_id: confirmationId, expires_at: expiresAt } });

	return {
		status: "required",
		confirmation_required: {
			confirmation_id: confirmationId,
			url: `${ctx.origin}/confirm/${token}`,
			message,
		},
	};
}

async function consumeConfirmation(
	ctx: AppContext,
	confirmationId: string,
	action: ConfirmationAction,
	payloadJson: string,
): Promise<ConfirmationResult> {
	const loaded = await loadConfirmationById(ctx, confirmationId);
	if (!loaded || loaded.row.user_id !== ctx.user.id) {
		throw new AppError("not_found", "No such confirmation for your account. Call again without confirmation_id to get a new one.");
	}
	const { row, envelope, status } = loaded;

	if (row.action !== action || canonicalJson(envelope.payload) !== payloadJson) {
		await audit(ctx, "confirmation.rejected", { detail: { action, confirmation_id: confirmationId, reason: "mismatch" } });
		throw new AppError(
			"invalid_request",
			"This confirmation was given for a different action or different parameters. Call again without confirmation_id to get a new one.",
		);
	}
	switch (status) {
		case "used":
			throw new AppError("conflict", "This confirmation has already been used. Call again without confirmation_id to get a new one.");
		case "cancelled":
			return { status: "declined" };
		case "expired":
			throw new AppError("gone", "This confirmation has expired. Call again without confirmation_id to get a new one.");
		case "pending":
			throw new AppError("confirmation_required", "Not confirmed yet: the user must open the confirmation URL and press Confirm first.", {
				details: { confirmation_id: confirmationId, status },
			});
		case "confirmed":
			break;
	}

	// Single use: only one caller can flip used_at from NULL.
	const changed = await run(
		ctx.db,
		"UPDATE confirmations SET used_at = ? WHERE token_hash = ? AND user_id = ? AND used_at IS NULL AND payload_json = ? AND expires_at > ?",
		nowIso(),
		row.token_hash,
		ctx.user.id,
		row.payload_json,
		nowIso(),
	);
	if (changed !== 1) {
		throw new AppError("conflict", "This confirmation has already been used. Call again without confirmation_id to get a new one.");
	}
	await audit(ctx, "confirmation.used", { detail: { action, confirmation_id: confirmationId } });
	return { status: "confirmed" };
}

/**
 * Records the browser decision (Confirm or Cancel) for a pending confirmation
 * owned by `ctx.user`. Compare-and-swap, so a double submit can't flip a
 * decision. Returns the resulting status.
 */
export async function decideConfirmation(ctx: AppContext, loaded: LoadedConfirmation, decision: "confirm" | "cancel"): Promise<ConfirmationStatus> {
	if (loaded.row.user_id !== ctx.user.id) throw new AppError("forbidden", "This confirmation belongs to another account.");
	if (loaded.status !== "pending") return loaded.status;
	const decidedAt = nowIso();
	const next: ConfirmationEnvelope = { ...loaded.envelope, state: decision === "confirm" ? "confirmed" : "cancelled", decided_at: decidedAt };
	const changed = await run(
		ctx.db,
		"UPDATE confirmations SET payload_json = ? WHERE token_hash = ? AND user_id = ? AND payload_json = ? AND used_at IS NULL AND expires_at > ?",
		JSON.stringify(next),
		loaded.row.token_hash,
		ctx.user.id,
		loaded.row.payload_json,
		decidedAt,
	);
	if (changed !== 1) {
		const fresh = await loadByRowKey(ctx, loaded.row.token_hash);
		return fresh?.status ?? "expired";
	}
	await audit(ctx, decision === "confirm" ? "confirmation.confirmed" : "confirmation.cancelled", {
		detail: { action: loaded.row.action, via: "browser" },
	});
	return next.state;
}

/**
 * Stores the result of an action that was executed directly on the browser
 * confirmation page, so a polling caller (CLI or control panel) that later
 * presents `confirmation_id` receives the outcome instead of a 409 conflict.
 */
export async function recordExecutedConfirmation(ctx: AppContext, confirmationId: string, result: unknown): Promise<void> {
	const loaded = await loadConfirmationById(ctx, confirmationId);
	if (!loaded || loaded.row.user_id !== ctx.user.id || !loaded.row.used_at) return;
	const next: ConfirmationEnvelope = { ...loaded.envelope, executed_result: result, result_collected_at: null };
	await run(
		ctx.db,
		"UPDATE confirmations SET payload_json = ? WHERE token_hash = ? AND user_id = ? AND payload_json = ?",
		JSON.stringify(next),
		loaded.row.token_hash,
		ctx.user.id,
		loaded.row.payload_json,
	);
}

/**
 * If `confirmationId` was already executed directly on the browser confirmation
 * page for this user and matching action/payload, atomically marks the result
 * collected (single use) and returns it. Returns `null` for confirmations that
 * have not been executed in the browser so normal validation runs.
 */
export async function collectExecutedConfirmation<T>(
	ctx: AppContext,
	confirmationId: string | undefined,
	action: ConfirmationAction,
	matches: (payload: Record<string, unknown>) => boolean,
): Promise<T | null> {
	if (confirmationId === undefined) return null;
	const loaded = await loadConfirmationById(ctx, confirmationId);
	if (!loaded || loaded.row.user_id !== ctx.user.id) return null;
	const { row, envelope } = loaded;
	if (!row.used_at || envelope.executed_result === undefined) return null;
	if (row.action !== action || !envelope.payload || typeof envelope.payload !== "object" || !matches(envelope.payload as Record<string, unknown>)) {
		await audit(ctx, "confirmation.rejected", { detail: { action, confirmation_id: confirmationId, reason: "mismatch" } });
		throw new AppError(
			"invalid_request",
			"This confirmation was given for a different action or different parameters. Call again without confirmation_id to get a new one.",
		);
	}
	if (envelope.result_collected_at) {
		throw new AppError("conflict", "This confirmation has already been used. Call again without confirmation_id to get a new one.");
	}
	const next: ConfirmationEnvelope = { ...envelope, result_collected_at: nowIso() };
	const changed = await run(
		ctx.db,
		"UPDATE confirmations SET payload_json = ? WHERE token_hash = ? AND user_id = ? AND payload_json = ?",
		JSON.stringify(next),
		row.token_hash,
		ctx.user.id,
		row.payload_json,
	);
	if (changed !== 1) {
		throw new AppError("conflict", "This confirmation has already been used. Call again without confirmation_id to get a new one.");
	}
	return envelope.executed_result as T;
}

/** `ConfirmationStatusResponse` from @shareskill/core/api. */
export type ConfirmationStatusInfo = ConfirmationStatusResponse;

/** GET /api/v1/confirmations/:id: status for CLI polling. Only the confirmation's own user can see it. */
export async function getConfirmationStatus(ctx: AppContext, confirmationId: string): Promise<ConfirmationStatusInfo> {
	const loaded = await loadConfirmationById(ctx, confirmationId);
	if (!loaded || loaded.row.user_id !== ctx.user.id) throw new AppError("not_found", "No such confirmation");
	return { id: confirmationId, status: loaded.status, action: loaded.row.action, expires_at: loaded.row.expires_at };
}
