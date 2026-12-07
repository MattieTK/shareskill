import type { DeleteSkillResult as CoreDeleteSkillResult } from "@shareskill/core/api";
import { audit } from "../audit.ts";
import type { AppContext } from "../context.ts";
import { all, batch, first, nowIso, stmt } from "../db.ts";
import { AppError } from "../errors.ts";
import { collectExecutedConfirmation } from "./confirmations.ts";
import { auditIf, confirmationGate, skillIdOf, type CancelledResult, type ConfirmationRequiredResult, type Elicit } from "./sharing.ts";
import { loadOwnedSkill } from "./skill-access.ts";
import { openTransfersOf } from "./transfers.ts";

/**
 * Deleting a skill (docs/SPEC.md §1): owner only, needs a `skill.delete`
 * confirmation. Soft delete: `deleted_at` is set (the skill disappears from
 * every visibility check and from search), the R2 bundles of all versions are
 * removed, open transfers are cancelled. Grants, versions metadata and the
 * audit log stay for history. Installed copies on people's machines are not
 * touched, and every message says so.
 */

export const INSTALLED_COPIES_NOTICE = "Copies already installed on people's machines are not removed.";

/** `DeleteSkillResult` from @shareskill/core/api, with `cancelled_transfers` always set. */
export type DeleteSkillResult = CoreDeleteSkillResult & { cancelled_transfers: string[] };

export async function deleteSkill(
	ctx: AppContext,
	input: { id: string; confirmation_id?: string; elicit?: Elicit },
): Promise<DeleteSkillResult | ConfirmationRequiredResult | CancelledResult> {
	const collected = await collectExecutedConfirmation<DeleteSkillResult>(ctx, input.confirmation_id, "skill.delete", (p) => p.skill === input.id);
	if (collected) return collected;
	const skill = await loadOwnedSkill(ctx, input.id);
	const skillId = skillIdOf(skill);

	const gate = await confirmationGate(ctx, {
		action: "skill.delete",
		message: `Delete ${skillId} from shareskill: nobody will be able to find, install or update it any more, and all its versions are removed. ${INSTALLED_COPIES_NOTICE}`,
		payload: { skill: skillId, skill_uuid: skill.id },
		confirmationId: input.confirmation_id,
		elicit: input.elicit,
	});
	if (gate) return gate;

	const now = nowIso();
	const transfers = await openTransfersOf(ctx, skill.id);
	const deletedCondition = "EXISTS (SELECT 1 FROM skills WHERE id = ? AND deleted_at = ? AND owner_id = ?)";
	const statements: D1PreparedStatement[] = [
		stmt(ctx.db, "UPDATE skills SET deleted_at = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL", now, now, skill.id, ctx.user.id),
		auditIf(ctx, "skill.deleted", { skillId: skill.id, detail: { id: skillId } }, deletedCondition, skill.id, now, ctx.user.id),
	];
	for (const transfer of transfers) {
		statements.push(
			stmt(
				ctx.db,
				`UPDATE transfers SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('awaiting_sender', 'awaiting_recipient') AND ${deletedCondition}`,
				now,
				transfer.id,
				skill.id,
				now,
				ctx.user.id,
			),
			auditIf(
				ctx,
				"transfer.cancelled",
				{ skillId: skill.id, targetEmail: transfer.to_email, detail: { transfer_id: transfer.id, reason: "skill_deleted" } },
				"EXISTS (SELECT 1 FROM transfers WHERE id = ? AND status = 'cancelled' AND updated_at = ?)",
				transfer.id,
				now,
			),
		);
	}
	await batch(ctx.db, statements);
	// Read back rather than trusting meta.changes (it also counts the FTS trigger writes).
	const after = await first<{ deleted_at: string | null; owner_id: string }>(ctx.db, "SELECT deleted_at, owner_id FROM skills WHERE id = ?", skill.id);
	if (after?.deleted_at !== now || after.owner_id !== ctx.user.id) {
		throw new AppError("conflict", `${skillId} was deleted or changed owner meanwhile; nothing was changed.`);
	}

	// Bundles: best effort after the commit (the skill is already invisible).
	const keys = (await all<{ r2_key: string }>(ctx.db, "SELECT r2_key FROM skill_versions WHERE skill_id = ?", skill.id)).map((row) => row.r2_key);
	try {
		for (let i = 0; i < keys.length; i += 1000) await ctx.env.BUNDLES.delete(keys.slice(i, i + 1000));
	} catch (error) {
		console.error("R2 delete failed", error);
		await audit(ctx, "skill.bundle_delete_failed", { skillId: skill.id, detail: { keys: keys.length } });
	}

	return {
		deleted: true,
		id: skillId,
		message: `Deleted ${skillId} from shareskill. ${INSTALLED_COPIES_NOTICE} Ask people who installed it to uninstall it if needed.`,
		cancelled_transfers: transfers.map((transfer) => transfer.id),
	};
}
