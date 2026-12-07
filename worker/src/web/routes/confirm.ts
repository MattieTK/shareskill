import { Hono } from "hono";
import { base64UrlEncode, timingSafeEqual } from "../../auth/crypto.ts";
import { cookieSecret, isSameOriginPost, requireBrowserUser } from "../../auth/session.ts";
import type { AppContext, User } from "../../context.ts";
import { AppError } from "../../errors.ts";
import {
	actionLabel,
	confirmationIdForToken,
	decideConfirmation,
	loadConfirmationByToken,
	recordExecutedConfirmation,
	type ConfirmationStatus,
	type LoadedConfirmation,
} from "../../services/confirmations.ts";
import { deleteSkill } from "../../services/deletion.ts";
import { isCancelledResult, isConfirmationRequiredResult, shareSkill } from "../../services/sharing.ts";
import { cancelSenderTransfer, transferSkill } from "../../services/transfers.ts";
import type { WebEnv } from "../app.ts";
import { errorPage, html, htmlResponse, page, type SafeHtml } from "../html.ts";

/**
 * /confirm/:token (docs/SPEC.md §9.1, §9.3): the browser half of the
 * confirmation-URL flow. Login-gated; only the user who requested the
 * confirmation can see or decide it. The POST is protected by the SameSite=Lax
 * session cookie, an Origin check and a CSRF token bound to the confirmation
 * and the user (HMAC with a key derived from COOKIE_ENCRYPTION_KEY).
 */
export const confirmPages = new Hono<WebEnv>();

const encoder = new TextEncoder();

async function csrfToken(env: Env, loaded: LoadedConfirmation, user: User): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(`shareskill/confirm-csrf/v1:${cookieSecret(env)}`),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${loaded.row.token_hash}:${user.id}`));
	return base64UrlEncode(mac);
}

function describeValue(value: unknown): string {
	if (Array.isArray(value)) return value.length === 0 ? "(none)" : value.map((item) => describeValue(item)).join(", ");
	if (value && typeof value === "object") return JSON.stringify(value);
	return String(value);
}

const HIDDEN_KEYS = new Set(["skill_uuid", "transfer_id", "upload_id"]);

function detailsList(loaded: LoadedConfirmation, user: User): SafeHtml {
	const payload = (loaded.envelope.payload ?? {}) as Record<string, unknown>;
	const rows = Object.entries(payload).filter(([key]) => !HIDDEN_KEYS.has(key));
	return html`<dl>
<dt>Action</dt><dd>${actionLabel(loaded.row.action)}</dd>
<dt>Account</dt><dd>${user.email}</dd>
${rows.map(([key, value]) => html`<dt>${key.replaceAll("_", " ")}</dt><dd>${describeValue(value)}</dd>`)}
<dt>Expires</dt><dd>${loaded.row.expires_at}</dd>
</dl>`;
}

/** Actions that execute immediately when the user presses Confirm on this page. */
function isDirectExecuteAction(action: string): boolean {
	return action === "share.company" || action === "skill.delete" || action === "transfer.send";
}

async function executeConfirmedAction(
	ctx: AppContext,
	loaded: LoadedConfirmation,
	confirmationId: string,
): Promise<{ summary: string } | null> {
	const payload = (loaded.envelope.payload ?? {}) as Record<string, unknown>;
	switch (loaded.row.action) {
		case "share.company": {
			const skill = typeof payload.skill === "string" ? payload.skill : "";
			const emails = Array.isArray(payload.emails) ? payload.emails.filter((e): e is string => typeof e === "string") : [];
			const result = await shareSkill(ctx, { id: skill, visibility: "company", emails, confirmation_id: confirmationId });
			if (isConfirmationRequiredResult(result) || isCancelledResult(result)) return null;
			await recordExecutedConfirmation(ctx, confirmationId, result);
			return { summary: result.effect };
		}
		case "skill.delete": {
			const skill = typeof payload.skill === "string" ? payload.skill : "";
			const result = await deleteSkill(ctx, { id: skill, confirmation_id: confirmationId });
			if (isConfirmationRequiredResult(result) || isCancelledResult(result)) return null;
			await recordExecutedConfirmation(ctx, confirmationId, result);
			return { summary: result.message };
		}
		case "transfer.send": {
			const skill = typeof payload.skill === "string" ? payload.skill : "";
			const toEmail = typeof payload.to_email === "string" ? payload.to_email : "";
			const result = await transferSkill(ctx, { id: skill, to_email: toEmail, confirmation_id: confirmationId });
			if (isConfirmationRequiredResult(result) || isCancelledResult(result)) return null;
			await recordExecutedConfirmation(ctx, confirmationId, result);
			return { summary: result.message };
		}
		default:
			return null;
	}
}

const STATUS_TEXT: Record<Exclude<ConfirmationStatus, "pending">, { title: string; body: string }> = {
	confirmed: { title: "Confirmed", body: "Go back to your agent or the shareskill CLI; it will finish the action now. You can close this page." },
	used: { title: "Already done", body: "This action has already been completed. You can close this page." },
	cancelled: { title: "Cancelled", body: "Nothing was changed. You can close this page." },
	expired: { title: "Expired", body: "This confirmation link has expired. Ask your agent or the CLI to start again." },
};

function statusPage(status: Exclude<ConfirmationStatus, "pending">, loaded: LoadedConfirmation, user: User, httpStatus = 200): Response {
	const text = STATUS_TEXT[status];
	return htmlResponse(
		page(
			text.title,
			html`<h1>${text.title}</h1>
<p>${text.body}</p>
<div class="card"><p>${loaded.envelope.message}</p>${detailsList(loaded, user)}</div>`,
		),
		{ status: httpStatus },
	);
}

function completedPage(summary: string, loaded: LoadedConfirmation, user: User): Response {
	return htmlResponse(
		page(
			"Done",
			html`<h1>Done</h1>
<p>${summary} You can close this page — no further action is needed in your agent.</p>
<div class="card"><p>${loaded.envelope.message}</p>${detailsList(loaded, user)}</div>`,
		),
	);
}

function wrongUserPage(user: User): Response {
	return htmlResponse(
		page(
			"Different account",
			html`<h1>This confirmation is for a different account</h1>
<p>You are signed in as <strong>${user.email}</strong>, but this confirmation was requested by someone else. Sign in as the account that asked for it.</p>
<form method="post" action="/logout"><button type="submit">Sign out</button></form>`,
		),
		{ status: 403 },
	);
}

confirmPages.get("/confirm/:token", async (c) => {
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	const loaded = await loadConfirmationByToken(auth.ctx, c.req.param("token"));
	if (!loaded) return errorPage(404, "Not found", "This confirmation link is not valid. Ask your agent or the CLI to start again.");
	if (loaded.row.user_id !== auth.user.id) return wrongUserPage(auth.user);
	if (loaded.status !== "pending") return statusPage(loaded.status, loaded, auth.user);

	const csrf = await csrfToken(c.env, loaded, auth.user);
	return htmlResponse(
		page(
			"Confirm",
			html`<h1>${actionLabel(loaded.row.action)}?</h1>
<p class="muted">Your agent or the shareskill CLI asked for your confirmation. This is exactly what will happen:</p>
<div class="warn"><p>${loaded.envelope.message}</p></div>
<div class="card">${detailsList(loaded, auth.user)}</div>
<form method="post">
<input type="hidden" name="csrf" value="${csrf}">
<div class="actions">
<button class="primary" type="submit" name="decision" value="confirm">Confirm</button>
<button type="submit" name="decision" value="cancel">Cancel</button>
</div>
</form>
<p class="muted">${isDirectExecuteAction(loaded.row.action) ? "Pressing Confirm completes this action right away." : "After confirming, go back to your agent or the CLI to finish."}</p>`,
		),
	);
});

confirmPages.post("/confirm/:token", async (c) => {
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	if (!isSameOriginPost(c.req.raw)) return errorPage(403, "Forbidden", "Cross-site request refused.");
	const token = c.req.param("token");
	const loaded = await loadConfirmationByToken(auth.ctx, token);
	if (!loaded) return errorPage(404, "Not found", "This confirmation link is not valid. Ask your agent or the CLI to start again.");
	if (loaded.row.user_id !== auth.user.id) return wrongUserPage(auth.user);

	let form: FormData;
	try {
		form = await c.req.raw.formData();
	} catch {
		return errorPage(400, "Bad request", "Expected a form submission.");
	}
	const csrf = form.get("csrf");
	if (typeof csrf !== "string" || !timingSafeEqual(csrf, await csrfToken(c.env, loaded, auth.user))) {
		return errorPage(403, "Forbidden", "The form expired or did not come from this page. Reload the page and try again.");
	}
	const decision = form.get("decision");
	if (decision !== "confirm" && decision !== "cancel") return errorPage(400, "Bad request", "Choose Confirm or Cancel.");

	const wasPending = loaded.status === "pending";
	const status = await decideConfirmation(auth.ctx, loaded, decision);
	if (status === "pending") return errorPage(409, "Try again", "The confirmation could not be updated. Reload the page.");

	if (wasPending && status === "cancelled" && loaded.row.action === "transfer.send") {
		const transferId = (loaded.envelope.payload as Record<string, unknown> | null)?.transfer_id;
		if (typeof transferId === "string") await cancelSenderTransfer(auth.ctx, transferId);
	}

	if (wasPending && status === "confirmed" && isDirectExecuteAction(loaded.row.action)) {
		try {
			const outcome = await executeConfirmedAction(auth.ctx, loaded, await confirmationIdForToken(token));
			if (outcome) return completedPage(outcome.summary, loaded, auth.user);
		} catch (error) {
			if (error instanceof AppError) {
				return errorPage(error.status, "Could not complete action", error.message);
			}
			throw error;
		}
	}

	return statusPage(status, loaded, auth.user);
});
