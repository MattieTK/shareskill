import type { CancelTransferResponse, RespondTransferResponse, Transfer, TransferResult } from "@shareskill/core/api";
import { auditActionSql, auditStatement } from "../audit.ts";
import { normalizeEmail } from "../config.ts";
import type { AppContext } from "../context.ts";
import { all, batch, first, newId, nowIso, stmt, type TransferRow, type TransferStatus } from "../db.ts";
import { AppError } from "../errors.ts";
import { collectExecutedConfirmation } from "./confirmations.ts";
import { sendTransferNotification, type NotificationStatus } from "./invites.ts";
import {
	auditIf,
	confirmationGate,
	normalizeCompanyEmails,
	skillIdOf,
	type CancelledResult,
	type ConfirmationRequiredResult,
	type Elicit,
} from "./sharing.ts";
import { loadOwnedSkill } from "./skill-access.ts";

/**
 * Ownership transfer (docs/SPEC.md §1, §5): the sender confirms
 * (`transfer.send`), the recipient explicitly accepts. On accept only
 * `skills.owner_id` changes; `namespace_handle` stays, so the id is stable.
 *
 * Lifecycle: awaiting_sender (created, waiting for the sender's confirmation)
 * → awaiting_recipient → accepted | declined | cancelled | expired.
 * One open transfer per skill. Open transfers expire 7 days after their last
 * step; expiry is applied lazily whenever transfers are read or changed.
 */

export const TRANSFER_TTL_MS = 7 * 24 * 60 * 60_000;
const OPEN = "('awaiting_sender', 'awaiting_recipient')";

/** `Transfer` from @shareskill/core/api. */
export type TransferInfo = Transfer & { status: TransferStatus };

/** `TransferResult` from @shareskill/core/api, with every optional field the Worker always sets. */
export type TransferSkillResult = TransferResult & {
	transfer: TransferInfo;
	message: string;
	/** Whether the recipient was emailed. They also see it in list_transfers either way. */
	notification_status: NotificationStatus;
};

/** `RespondTransferResponse` / `CancelTransferResponse` from @shareskill/core/api. */
export type RespondTransferResult = RespondTransferResponse & CancelTransferResponse & { transfer: TransferInfo };

interface TransferJoinRow extends TransferRow {
	namespace_handle: string;
	name: string;
	from_handle: string;
	from_email: string;
	from_display_name: string | null;
}

const SELECT_TRANSFER = `SELECT t.*, s.namespace_handle, s.name, u.handle AS from_handle, u.email AS from_email, u.display_name AS from_display_name
FROM transfers t JOIN skills s ON s.id = t.skill_id JOIN users u ON u.id = t.from_user`;

function toInfo(ctx: AppContext, row: TransferJoinRow): TransferInfo {
	return {
		id: row.id,
		skill_id: skillIdOf(row),
		from: { handle: row.from_handle, email: row.from_email, display_name: row.from_display_name },
		to_email: row.to_email,
		status: row.status,
		direction: row.to_email === ctx.user.email ? "incoming" : "outgoing",
		created_at: row.created_at,
		updated_at: row.updated_at,
		expires_at: row.expires_at,
	};
}

async function loadTransfer(ctx: AppContext, id: string): Promise<TransferJoinRow | null> {
	return first<TransferJoinRow>(ctx.db, `${SELECT_TRANSFER} WHERE t.id = ?`, id);
}

/** Marks open transfers past `expires_at` as expired (system audit rows, no actor). */
export async function expireStaleTransfers(ctx: AppContext): Promise<void> {
	const now = nowIso();
	const stale = await all<TransferRow>(ctx.db, `SELECT * FROM transfers WHERE status IN ${OPEN} AND expires_at <= ? LIMIT 100`, now);
	if (stale.length === 0) return;
	const statements: D1PreparedStatement[] = [];
	for (const row of stale) {
		statements.push(
			stmt(ctx.db, `UPDATE transfers SET status = 'expired', updated_at = ? WHERE id = ? AND status IN ${OPEN} AND expires_at <= ?`, now, row.id, now),
			stmt(
				ctx.db,
				`INSERT INTO audit_log (id, at, actor_id, action, skill_id, target_email, detail_json) SELECT ?, ?, NULL, ${auditActionSql("transfer.expired")}, ?, ?, ? WHERE EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'expired' AND updated_at = ?)`,
				newId(),
				now,
				row.skill_id,
				row.to_email,
				JSON.stringify({ transfer_id: row.id, from_status: row.status }),
				row.id,
				now,
			),
		);
	}
	await batch(ctx.db, statements);
}

async function cancelRow(ctx: AppContext, row: TransferRow, reason: string): Promise<boolean> {
	const now = nowIso();
	const [update] = await batch(ctx.db, [
		stmt(ctx.db, `UPDATE transfers SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ${OPEN}`, now, row.id),
		auditIf(
			ctx,
			"transfer.cancelled",
			{ skillId: row.skill_id, targetEmail: row.to_email, detail: { transfer_id: row.id, reason } },
			"EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'cancelled' AND updated_at = ?)",
			row.id,
			now,
		),
	]);
	return (update?.meta.changes ?? 0) === 1;
}

/** Cancels an `awaiting_sender` transfer when the sender clicks Cancel on the confirmation page. */
export async function cancelSenderTransfer(ctx: AppContext, transferId: string): Promise<void> {
	const row = await first<TransferRow>(
		ctx.db,
		"SELECT * FROM transfers WHERE id = ? AND from_user = ? AND status = 'awaiting_sender'",
		transferId,
		ctx.user.id,
	);
	if (row) await cancelRow(ctx, row, "sender_declined");
}

/**
 * transfer_skill / POST /skills/:ns/:name/transfer. Owner only; the recipient
 * must be a company address other than yourself. Needs a `transfer.send`
 * confirmation, then waits for the recipient (who is emailed).
 */
export async function transferSkill(
	ctx: AppContext,
	input: { id: string; to_email: string; confirmation_id?: string; elicit?: Elicit },
): Promise<TransferSkillResult | ConfirmationRequiredResult | CancelledResult> {
	await expireStaleTransfers(ctx);
	const [toEmail] = normalizeCompanyEmails(ctx.env, [input.to_email]);
	if (!toEmail) throw new AppError("invalid_request", "to_email is required");
	if (input.confirmation_id !== undefined) {
		const collected = await collectExecutedConfirmation<TransferSkillResult>(
			ctx,
			input.confirmation_id,
			"transfer.send",
			(p) => p.skill === input.id && p.to_email === toEmail,
		);
		if (collected) return collected;
	}
	const skill = await loadOwnedSkill(ctx, input.id);
	if (toEmail === ctx.user.email) throw new AppError("invalid_request", "You already own this skill; choose someone else to transfer it to.");
	const skillId = skillIdOf(skill);

	const open = await all<TransferRow>(ctx.db, `SELECT * FROM transfers WHERE skill_id = ? AND status IN ${OPEN} ORDER BY created_at`, skill.id);
	const waiting = open.find((row) => row.status === "awaiting_recipient");
	if (waiting) {
		throw new AppError("conflict", `${skillId} already has an open transfer to ${waiting.to_email}. Cancel it first.`, {
			details: { transfer_id: waiting.id },
		});
	}
	let transfer = open.find((row) => row.from_user === ctx.user.id && row.to_email === toEmail);
	for (const row of open) {
		if (row !== transfer) await cancelRow(ctx, row, "superseded");
	}

	if (!transfer) {
		const now = new Date();
		transfer = {
			id: newId(),
			skill_id: skill.id,
			from_user: ctx.user.id,
			to_email: toEmail,
			status: "awaiting_sender",
			created_at: nowIso(now),
			updated_at: nowIso(now),
			expires_at: nowIso(new Date(now.getTime() + TRANSFER_TTL_MS)),
		};
		await batch(ctx.db, [
			stmt(
				ctx.db,
				"INSERT INTO transfers (id, skill_id, from_user, to_email, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, 'awaiting_sender', ?, ?, ?)",
				transfer.id,
				transfer.skill_id,
				transfer.from_user,
				transfer.to_email,
				transfer.created_at,
				transfer.updated_at,
				transfer.expires_at,
			),
			auditStatement(ctx, "transfer.requested", { skillId: skill.id, targetEmail: toEmail, detail: { transfer_id: transfer.id } }),
		]);
	}

	const gate = await confirmationGate(ctx, {
		action: "transfer.send",
		message:
			`Transfer ownership of ${skillId} to ${toEmail}. Once they accept, they become its owner (the id ${skillId} does not change) ` +
			`and you can no longer publish, share or delete it; you keep access only if it is shared with you or the whole company.`,
		payload: { skill: skillId, skill_uuid: skill.id, to_email: toEmail, transfer_id: transfer.id },
		confirmationId: input.confirmation_id,
		elicit: input.elicit,
	});
	if (gate) {
		if ("cancelled" in gate) await cancelRow(ctx, transfer, "sender_declined");
		return gate;
	}

	const now = new Date();
	const nowText = nowIso(now);
	const expiresAt = nowIso(new Date(now.getTime() + TRANSFER_TTL_MS));
	await batch(ctx.db, [
		stmt(
			ctx.db,
			`UPDATE transfers SET status = 'awaiting_recipient', updated_at = ?, expires_at = ?
			 WHERE id = ? AND status = 'awaiting_sender' AND from_user = ?
			   AND EXISTS (SELECT 1 FROM skills WHERE id = transfers.skill_id AND owner_id = ? AND deleted_at IS NULL)
			   AND NOT EXISTS (SELECT 1 FROM transfers o WHERE o.skill_id = transfers.skill_id AND o.status = 'awaiting_recipient')`,
			nowText,
			expiresAt,
			transfer.id,
			ctx.user.id,
			ctx.user.id,
		),
		auditIf(
			ctx,
			"transfer.confirmed",
			{ skillId: skill.id, targetEmail: toEmail, detail: { transfer_id: transfer.id } },
			"EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'awaiting_recipient' AND updated_at = ?)",
			transfer.id,
			nowText,
		),
	]);
	const row = await loadTransfer(ctx, transfer.id);
	if (!row || row.status !== "awaiting_recipient" || row.updated_at !== nowText) {
		throw new AppError("conflict", `The transfer of ${skillId} could not be sent: it was cancelled, expired, or the skill changed. Start again.`);
	}

	const notification = await sendTransferNotification(ctx, {
		email: toEmail,
		skillId,
		skillUuid: skill.id,
		transferId: row.id,
		expiresAt: row.expires_at,
	});
	return {
		transfer: toInfo(ctx, row),
		message: `Waiting for ${toEmail} to accept (until ${row.expires_at}). You stay the owner until then and can cancel it.`,
		notification_status: notification,
	};
}

/** list_transfers / GET /transfers: incoming and outgoing transfers, open ones first. */
export async function listTransfers(ctx: AppContext): Promise<{ transfers: TransferInfo[] }> {
	await expireStaleTransfers(ctx);
	const rows = await all<TransferJoinRow>(
		ctx.db,
		`${SELECT_TRANSFER} WHERE t.to_email = ? OR t.from_user = ?
		 ORDER BY CASE WHEN t.status IN ${OPEN} THEN 0 ELSE 1 END, t.updated_at DESC LIMIT 100`,
		ctx.user.email,
		ctx.user.id,
	);
	// The recipient only sees transfers the sender has confirmed.
	return {
		transfers: rows.filter((row) => !(row.status === "awaiting_sender" && row.from_user !== ctx.user.id)).map((row) => toInfo(ctx, row)),
	};
}

/** Sender cancels an open transfer. */
export async function cancelTransfer(ctx: AppContext, input: { transfer_id: string }): Promise<RespondTransferResult> {
	await expireStaleTransfers(ctx);
	const row = await loadTransfer(ctx, input.transfer_id);
	if (!row || (row.from_user !== ctx.user.id && row.to_email !== ctx.user.email)) throw new AppError("not_found", "No such transfer");
	if (row.from_user !== ctx.user.id) throw new AppError("forbidden", "Only the sender can cancel a transfer; the recipient can decline it.");
	if (row.status !== "awaiting_sender" && row.status !== "awaiting_recipient") {
		throw new AppError(row.status === "expired" ? "gone" : "conflict", `This transfer is already ${row.status}.`);
	}
	if (!(await cancelRow(ctx, row, "sender_cancelled"))) throw new AppError("conflict", "This transfer changed meanwhile; list transfers and try again.");
	const fresh = (await loadTransfer(ctx, row.id))!;
	return { transfer: toInfo(ctx, fresh), message: `Cancelled the transfer of ${skillIdOf(row)} to ${row.to_email}. You are still the owner.` };
}

/**
 * respond_to_transfer / POST /transfers/:id {accept}. The recipient accepts or
 * declines; the sender may call it with accept=false to cancel.
 */
export async function respondToTransfer(ctx: AppContext, input: { transfer_id: string; accept: boolean }): Promise<RespondTransferResult> {
	await expireStaleTransfers(ctx);
	const row = await loadTransfer(ctx, input.transfer_id);
	const isRecipient = row?.to_email === normalizeEmail(ctx.user.email);
	const isSender = row?.from_user === ctx.user.id;
	if (!row || (!isRecipient && !isSender) || (isRecipient && !isSender && row.status === "awaiting_sender")) {
		throw new AppError("not_found", "No such transfer");
	}
	if (!isRecipient) {
		if (input.accept) throw new AppError("forbidden", "Only the recipient can accept a transfer.");
		return cancelTransfer(ctx, input);
	}
	if (row.status !== "awaiting_recipient") {
		throw new AppError(row.status === "expired" ? "gone" : "conflict", `This transfer is already ${row.status}.`);
	}
	const skillId = skillIdOf(row);
	const now = nowIso();

	if (!input.accept) {
		await batch(ctx.db, [
			stmt(ctx.db, "UPDATE transfers SET status = 'declined', updated_at = ? WHERE id = ? AND status = 'awaiting_recipient' AND expires_at > ?", now, row.id, now),
			auditIf(
				ctx,
				"transfer.declined",
				{ skillId: row.skill_id, targetEmail: row.to_email, detail: { transfer_id: row.id } },
				"EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'declined' AND updated_at = ?)",
				row.id,
				now,
			),
		]);
		const fresh = (await loadTransfer(ctx, row.id))!;
		if (fresh.status !== "declined") throw new AppError("conflict", `This transfer is already ${fresh.status}.`);
		return { transfer: toInfo(ctx, fresh), message: `Declined. ${skillId} stays with ${row.from_email}.` };
	}

	// Accept: stale-state checks and the ownership change in one transaction.
	await batch(ctx.db, [
		stmt(
			ctx.db,
			`UPDATE skills SET owner_id = ?, updated_at = ?
			 WHERE id = ? AND owner_id = ? AND deleted_at IS NULL
			   AND EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'awaiting_recipient' AND to_email = ? AND expires_at > ?)`,
			ctx.user.id,
			now,
			row.skill_id,
			row.from_user,
			row.id,
			ctx.user.email,
			now,
		),
		stmt(
			ctx.db,
			`UPDATE transfers SET status = 'accepted', updated_at = ?
			 WHERE id = ? AND status = 'awaiting_recipient' AND to_email = ? AND expires_at > ?
			   AND EXISTS (SELECT 1 FROM skills WHERE id = ? AND owner_id = ? AND updated_at = ? AND deleted_at IS NULL)`,
			now,
			row.id,
			ctx.user.email,
			now,
			row.skill_id,
			ctx.user.id,
			now,
		),
		auditIf(
			ctx,
			"transfer.accepted",
			{ skillId: row.skill_id, targetEmail: row.to_email, detail: { transfer_id: row.id, from_user: row.from_user, namespace: row.namespace_handle } },
			"EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'accepted' AND updated_at = ?)",
			row.id,
			now,
		),
	]);
	const fresh = (await loadTransfer(ctx, row.id))!;
	if (fresh.status !== "accepted") {
		if (fresh.status === "awaiting_recipient") await cancelRow(ctx, fresh, "stale");
		throw new AppError("conflict", `The transfer of ${skillId} can no longer be accepted: the skill was deleted or changed owner meanwhile.`);
	}
	return {
		transfer: toInfo(ctx, fresh),
		message: `You now own ${skillId}. Its id is unchanged; visibility and grants are as before.`,
	};
}

/** Open (awaiting_*) transfers of a skill (used by delete). */
export async function openTransfersOf(ctx: AppContext, skillUuid: string): Promise<TransferRow[]> {
	return all<TransferRow>(ctx.db, `SELECT * FROM transfers WHERE skill_id = ? AND status IN ${OPEN}`, skillUuid);
}

