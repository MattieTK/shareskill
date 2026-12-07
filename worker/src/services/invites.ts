import type { InviteStatus as CoreInviteStatus, NotificationStatus as CoreNotificationStatus } from "@shareskill/core/api";
import { audit } from "../audit.ts";
import { isCompanyEmail, normalizeEmail } from "../config.ts";
import type { AppContext } from "../context.ts";
import { first, nowIso, run, type InviteRow } from "../db.ts";
import { escapeHtml } from "../web/html.ts";

/**
 * Outbound email (docs/SPEC.md §9.4): invites for people who are shared a
 * skill before they have signed up, and transfer notifications.
 *
 * Sent through the Cloudflare Email Service send binding `EMAIL`
 * (`env.EMAIL.send({from, to, subject, text, html})`), from `INVITE_FROM`,
 * only to COMPANY_DOMAINS addresses. Emails never contain skill content: only
 * the sender's name/email, the skill id and how to connect (PUBLIC_URL).
 *
 * Limits: one invite per recipient per 24 h (`invites` table) and 50 emails
 * per sender per 24 h (counted from `invite.sent` / `transfer.notified` audit
 * rows). Failures never fail the calling action: they are audited and
 * reported as a status.
 *
 * Tests swap the transport with `setEmailSender()`.
 */

export interface OutboundEmail {
	from: { email: string; name: string };
	to: string;
	subject: string;
	text: string;
	html: string;
}

export type EmailSender = (env: Env, message: OutboundEmail) => Promise<void>;

/** Default transport: the Email Service send binding. */
export const bindingEmailSender: EmailSender = async (env, message) => {
	await env.EMAIL.send({ from: message.from, to: message.to, subject: message.subject, text: message.text, html: message.html });
};

let currentSender: EmailSender = bindingEmailSender;

/** Replaces the email transport (tests). Pass null to restore the binding. */
export function setEmailSender(sender: EmailSender | null): void {
	currentSender = sender ?? bindingEmailSender;
}

export const RECIPIENT_INTERVAL_MS = 24 * 60 * 60_000;
export const SENDER_DAILY_LIMIT = 50;
/** Audit actions that count towards a sender's daily email limit. */
const COUNTED_ACTIONS = ["invite.sent", "transfer.notified"] as const;

/** What happened about an invite email (`InviteStatusSchema` in @shareskill/core/api). */
export type InviteStatus = CoreInviteStatus;

/** Removes control characters (header-injection and layout safety for names in subjects). */
function oneLine(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 200);
}

function senderName(ctx: AppContext): string {
	const display = ctx.user.displayName ? oneLine(ctx.user.displayName) : "";
	return display ? `${display} (${ctx.user.email})` : ctx.user.email;
}

async function senderQuotaExceeded(ctx: AppContext): Promise<boolean> {
	const since = nowIso(new Date(Date.now() - RECIPIENT_INTERVAL_MS));
	const row = await first<{ n: number }>(
		ctx.db,
		`SELECT COUNT(*) AS n FROM audit_log WHERE actor_id = ? AND at > ? AND action IN (${COUNTED_ACTIONS.map(() => "?").join(", ")})`,
		ctx.user.id,
		since,
		...COUNTED_ACTIONS,
	);
	return (row?.n ?? 0) >= SENDER_DAILY_LIMIT;
}

function errorCode(error: unknown): string {
	if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") {
		return (error as { code: string }).code;
	}
	return error instanceof Error ? error.name : "unknown";
}

function from(env: Env): { email: string; name: string } {
	return { email: env.INVITE_FROM, name: "shareskill" };
}

export function inviteEmail(ctx: AppContext, to: string, skillId: string): OutboundEmail {
	const origin = ctx.origin;
	const sharer = senderName(ctx);
	const subject = `${sharer} shared the skill ${skillId} with you on shareskill`;
	const text = `${sharer} shared the skill ${skillId} with you on shareskill, your company's private registry for Agent Skills.

To get it, connect your agent or install the shareskill CLI. Instructions:
${origin}/

Sign in with your company account (${to}).`;
	const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5">
<p><strong>${escapeHtml(sharer)}</strong> shared the skill <code>${escapeHtml(skillId)}</code> with you on shareskill, your company's private registry for Agent Skills.</p>
<p>To get it, connect your agent or install the shareskill CLI: <a href="${escapeHtml(origin)}/">${escapeHtml(origin)}</a></p>
<p style="color:#666">Sign in with your company account (${escapeHtml(to)}).</p>
</body></html>`;
	return { from: from(ctx.env), to, subject, text, html };
}

export function transferEmail(ctx: AppContext, to: string, skillId: string, expiresAt: string): OutboundEmail {
	const origin = ctx.origin;
	const sharer = senderName(ctx);
	const subject = `${sharer} wants to transfer the skill ${skillId} to you on shareskill`;
	const text = `${sharer} wants to make you the owner of the skill ${skillId} on shareskill.

Nothing changes until you accept. Ask your agent to list your shareskill transfers (list_transfers), or run:
  shareskill transfers
  shareskill accept <transfer-id>    (or: shareskill decline <transfer-id>)

The request expires at ${expiresAt}. How to connect: ${origin}/`;
	const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5">
<p><strong>${escapeHtml(sharer)}</strong> wants to make you the owner of the skill <code>${escapeHtml(skillId)}</code> on shareskill.</p>
<p>Nothing changes until you accept. Ask your agent to list your shareskill transfers, or run <code>shareskill transfers</code> and then <code>shareskill accept &lt;transfer-id&gt;</code> (or <code>decline</code>).</p>
<p style="color:#666">The request expires at ${escapeHtml(expiresAt)}. How to connect: <a href="${escapeHtml(origin)}/">${escapeHtml(origin)}</a></p>
</body></html>`;
	return { from: from(ctx.env), to, subject, text, html };
}

/**
 * Sends a share invite to `email` (someone who has not signed up yet) for
 * `skillId`, subject to the per-recipient and per-sender limits. Never throws
 * for delivery problems.
 */
export async function sendShareInvite(ctx: AppContext, input: { email: string; skillId: string; skillUuid: string }): Promise<InviteStatus> {
	const email = normalizeEmail(input.email);
	if (!isCompanyEmail(ctx.env, email)) return "not_company_email";

	const now = new Date();
	const nowText = nowIso(now);
	const windowStart = nowIso(new Date(now.getTime() - RECIPIENT_INTERVAL_MS));
	const previous = await first<InviteRow>(ctx.db, "SELECT * FROM invites WHERE email = ?", email);
	if (previous && previous.last_sent_at > windowStart) return "rate_limited_recipient";
	if (await senderQuotaExceeded(ctx)) {
		await audit(ctx, "invite.rate_limited", { skillId: input.skillUuid, targetEmail: email, detail: { reason: "sender_daily_limit" } });
		return "rate_limited_sender";
	}

	// Claim the recipient slot atomically, so concurrent shares send one email.
	const claimed = await run(
		ctx.db,
		`INSERT INTO invites (email, first_invited_at, last_sent_at, sent_count) VALUES (?, ?, ?, 1)
		 ON CONFLICT (email) DO UPDATE SET last_sent_at = excluded.last_sent_at, sent_count = invites.sent_count + 1
		 WHERE invites.last_sent_at <= ?`,
		email,
		nowText,
		nowText,
		windowStart,
	);
	if (claimed !== 1) return "rate_limited_recipient";

	try {
		await currentSender(ctx.env, inviteEmail(ctx, email, input.skillId));
	} catch (error) {
		// Release the claim so a later share can retry.
		if (previous) {
			await run(
				ctx.db,
				"UPDATE invites SET last_sent_at = ?, sent_count = ? WHERE email = ? AND last_sent_at = ?",
				previous.last_sent_at,
				previous.sent_count,
				email,
				nowText,
			);
		} else {
			await run(ctx.db, "DELETE FROM invites WHERE email = ? AND last_sent_at = ?", email, nowText);
		}
		console.error("Invite email failed", errorCode(error));
		await audit(ctx, "invite.failed", { skillId: input.skillUuid, targetEmail: email, detail: { error: errorCode(error) } });
		return "failed";
	}
	await audit(ctx, "invite.sent", { skillId: input.skillUuid, targetEmail: email });
	return "sent";
}

/** Whether a transfer recipient was emailed (`NotificationStatusSchema` in @shareskill/core/api). */
export type NotificationStatus = CoreNotificationStatus;

/** Emails the recipient of a transfer. Never throws for delivery problems. */
export async function sendTransferNotification(
	ctx: AppContext,
	input: { email: string; skillId: string; skillUuid: string; transferId: string; expiresAt: string },
): Promise<NotificationStatus> {
	const email = normalizeEmail(input.email);
	if (!isCompanyEmail(ctx.env, email)) return "not_company_email";
	if (await senderQuotaExceeded(ctx)) return "rate_limited_sender";
	try {
		await currentSender(ctx.env, transferEmail(ctx, email, input.skillId, input.expiresAt));
	} catch (error) {
		console.error("Transfer notification failed", errorCode(error));
		await audit(ctx, "transfer.notify_failed", {
			skillId: input.skillUuid,
			targetEmail: email,
			detail: { transfer_id: input.transferId, error: errorCode(error) },
		});
		return "failed";
	}
	await audit(ctx, "transfer.notified", { skillId: input.skillUuid, targetEmail: email, detail: { transfer_id: input.transferId } });
	return "sent";
}
