import { parseSkillId } from "@skillshare/core";
import type { AppContext } from "../context.ts";
import { first, VISIBLE_TO_VIEWER, type SkillRow } from "../db.ts";
import { AppError } from "../errors.ts";

/**
 * Shared skill lookups with authorization baked in. Every service that takes a
 * skill id from a caller MUST resolve it through one of these, so the
 * visibility predicate (docs/SPEC.md §5) lives in exactly one place.
 *
 * Unknown and invisible skills both raise `not_found`, so callers can't probe
 * for private skill names.
 */

/** Parses "@ns/name" (or "ns/name"); throws invalid_request on bad input. */
export function parseSkillIdOrThrow(id: string): { namespace: string; name: string } {
	const parsed = parseSkillId(id.startsWith("@") ? id : `@${id}`);
	if (!parsed) throw new AppError("invalid_request", `Not a valid skill id: ${id} (expected @handle/skill-name)`);
	return parsed;
}

/** A live skill the current user can see (owner, granted, or company-wide). */
export async function loadVisibleSkill(ctx: AppContext, id: string): Promise<SkillRow> {
	const { namespace, name } = parseSkillIdOrThrow(id);
	const row = await first<SkillRow>(
		ctx.db,
		`SELECT s.* FROM skills s WHERE s.namespace_handle = ? AND s.name = ? AND ${VISIBLE_TO_VIEWER}`,
		namespace,
		name,
		ctx.user.id,
		ctx.user.email,
	);
	if (!row) throw new AppError("not_found", `No skill ${id} that you can access`);
	return row;
}

/** A live skill the current user owns; `not_found` if invisible, `forbidden` if visible but not owned. */
export async function loadOwnedSkill(ctx: AppContext, id: string): Promise<SkillRow> {
	const row = await loadVisibleSkill(ctx, id);
	if (row.owner_id !== ctx.user.id) throw new AppError("forbidden", `Only the owner of ${id} can do this`);
	return row;
}
