import { formatSkillId } from "@skillshare/core";
import type { SetSkillListedResponse } from "@skillshare/core/api";
import { auditStatement } from "../audit.ts";
import type { AppContext } from "../context.ts";
import { all, batch, first, nowIso, stmt, VISIBLE_TO_VIEWER, type SkillRow, type SkillVersionRow } from "../db.ts";
import { loadVisibleSkill } from "./skill-access.ts";

/**
 * The viewer's **MCP skill list** (docs/SPEC.md §13.2): which skills
 * `skills/list` returns to them through the MCP Skills extension, plus MCP
 * usage counting (`skill_uses`).
 *
 * - **Listed by default:** the viewer's own live skills, and live `people`
 *   skills that grant the viewer's email.
 * - `skill_list_prefs.state`: `added` puts any visible skill in the list (this
 *   is how company-wide skills of others get there), `hidden` takes one out.
 * - Listed = `(default AND state IS NOT 'hidden') OR state = 'added'`, always
 *   intersected with `VISIBLE_TO_VIEWER`: a pref on a skill the viewer can no
 *   longer see has no effect, and no query here returns anything about it.
 *
 * Reads (`skills/get`, `resources/read`) are not limited to the list: they
 * serve any skill the viewer can see (see src/mcp/skills.ts).
 */

export type ListPrefState = "added" | "hidden";

/**
 * SQL: is skill `s` in the viewer's list by default? Bind the viewer's id and
 * email, in that order.
 */
const LISTED_BY_DEFAULT = `(s.owner_id = ? OR (s.visibility = 'people' AND EXISTS (SELECT 1 FROM grants g WHERE g.skill_id = s.id AND g.email = ?)))`;

/** The listing rule, for one skill the viewer can see. */
export function isListed(byDefault: boolean, state: ListPrefState | null | undefined): boolean {
	return state === "added" || (byDefault && state !== "hidden");
}

/** D1 allows 100 bound parameters per statement; id lists are chunked below that. */
const ID_CHUNK = 80;

function chunks<T>(items: readonly T[], size = ID_CHUNK): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/**
 * `listed` / `listed_by_default` for each of `skillIds` (internal UUIDs) that
 * the viewer can see. Skills the viewer can't see (or that don't exist) are
 * simply absent from the map.
 */
export async function listPrefsFor(ctx: AppContext, skillIds: string[]): Promise<Map<string, { listed: boolean; listed_by_default: boolean }>> {
	const out = new Map<string, { listed: boolean; listed_by_default: boolean }>();
	const unique = [...new Set(skillIds)];
	for (const ids of chunks(unique)) {
		const rows = await all<{ id: string; by_default: number; state: ListPrefState | null }>(
			ctx.db,
			`SELECT s.id, ${LISTED_BY_DEFAULT} AS by_default, p.state
       FROM skills s LEFT JOIN skill_list_prefs p ON p.user_id = ? AND p.skill_id = s.id
       WHERE s.id IN (${ids.map(() => "?").join(", ")}) AND ${VISIBLE_TO_VIEWER}`,
			ctx.user.id,
			ctx.user.email,
			ctx.user.id,
			...ids,
			ctx.user.id,
			ctx.user.email,
		);
		for (const row of rows) {
			const byDefault = row.by_default === 1;
			out.set(row.id, { listed: isListed(byDefault, row.state), listed_by_default: byDefault });
		}
	}
	return out;
}

/** Adds `listed` to summaries (search, get) for the viewer. `uuidOf` maps a summary to its internal skill id. */
export async function withListed<T extends object>(ctx: AppContext, items: T[], uuidOf: (item: T) => string): Promise<(T & { listed: boolean })[]> {
	const prefs = await listPrefsFor(ctx, items.map(uuidOf));
	return items.map((item) => ({ ...item, listed: prefs.get(uuidOf(item))?.listed ?? false }));
}

// ---------------------------------------------------------------------------
// set_skill_listed / PUT /api/v1/skills/:ns/:name/listed

export type SetSkillListedResult = SetSkillListedResponse;

/**
 * Puts a visible skill in, or takes it out of, the viewer's MCP skill list.
 * The choice is stored explicitly (`added` / `hidden`) even when it matches
 * the default, so it survives later visibility changes by the owner. Audited
 * as `skill.list_pref_changed` (a preference: the admin panel never lists it).
 */
export async function setSkillListed(ctx: AppContext, input: { id: string; listed: boolean }): Promise<SetSkillListedResult> {
	const skill = await loadVisibleSkill(ctx, input.id);
	const id = formatSkillId(skill.namespace_handle, skill.name);
	const state: ListPrefState = input.listed ? "added" : "hidden";
	const current = await first<{ state: ListPrefState; by_default: number }>(
		ctx.db,
		`SELECT p.state, ${LISTED_BY_DEFAULT} AS by_default FROM skills s LEFT JOIN skill_list_prefs p ON p.user_id = ? AND p.skill_id = s.id WHERE s.id = ?`,
		ctx.user.id,
		ctx.user.email,
		ctx.user.id,
		skill.id,
	);
	const byDefault = current?.by_default === 1;
	if (current?.state !== state) {
		await batch(ctx.db, [
			stmt(
				ctx.db,
				`INSERT INTO skill_list_prefs (user_id, skill_id, state, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, skill_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
				ctx.user.id,
				skill.id,
				state,
				nowIso(),
			),
			auditStatement(ctx, "skill.list_pref_changed", { skillId: skill.id, detail: { listed: input.listed } }),
		]);
	}
	const listed = isListed(byDefault, state);
	return {
		id,
		listed,
		listed_by_default: byDefault,
		effect: listed
			? `${id} is in your MCP skill list: MCP clients that support skills (e.g. Claude Code, claude.ai) offer it to you as a skill.`
			: `${id} is no longer in your MCP skill list. You can still find, read and install it.`,
	};
}

// ---------------------------------------------------------------------------
// skills/list data

/** A live skill the viewer can see, with its latest version and owner handle. */
export type VisibleSkillVersion = SkillRow & {
	owner_handle: string;
	version: SkillVersionRow;
};

type ListingRow = SkillRow & {
	owner_handle: string;
	v_sha256: string;
	v_size_bytes: number;
	v_file_count: number;
	v_manifest_json: string;
	v_frontmatter_json: string;
	v_r2_key: string;
	v_changelog: string | null;
	v_published_by: string;
	v_created_at: string;
};

const LISTING_COLUMNS = `s.*, u.handle AS owner_handle,
  v.sha256 AS v_sha256, v.size_bytes AS v_size_bytes, v.file_count AS v_file_count, v.manifest_json AS v_manifest_json,
  v.frontmatter_json AS v_frontmatter_json, v.r2_key AS v_r2_key, v.changelog AS v_changelog,
  v.published_by AS v_published_by, v.created_at AS v_created_at`;

const LISTING_FROM = `skills s
  JOIN users u ON u.id = s.owner_id
  JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.latest_version`;

function toVisibleSkillVersion(row: ListingRow): VisibleSkillVersion {
	const { v_sha256, v_size_bytes, v_file_count, v_manifest_json, v_frontmatter_json, v_r2_key, v_changelog, v_published_by, v_created_at, ...skill } = row;
	return {
		...skill,
		version: {
			skill_id: skill.id,
			version: skill.latest_version!,
			sha256: v_sha256,
			size_bytes: v_size_bytes,
			file_count: v_file_count,
			manifest_json: v_manifest_json,
			frontmatter_json: v_frontmatter_json,
			r2_key: v_r2_key,
			changelog: v_changelog,
			published_by: v_published_by,
			created_at: v_created_at,
		},
	};
}

/** Keyset position in the listing order (namespace, name). */
export interface ListingPosition {
	namespace: string;
	name: string;
}

/**
 * One page of the viewer's MCP skill list, ordered by `@namespace/name`,
 * starting after `after`. `next` is set when there may be more.
 */
export async function listedSkillsPage(
	ctx: AppContext,
	input: { after?: ListingPosition; limit: number },
): Promise<{ items: VisibleSkillVersion[]; next?: ListingPosition }> {
	const params: (string | number)[] = [ctx.user.id, ctx.user.id, ctx.user.email, ctx.user.id, ctx.user.email];
	let sql = `SELECT ${LISTING_COLUMNS}
     FROM ${LISTING_FROM}
     LEFT JOIN skill_list_prefs p ON p.user_id = ? AND p.skill_id = s.id
     WHERE ${VISIBLE_TO_VIEWER}
       AND (p.state = 'added' OR (${LISTED_BY_DEFAULT} AND p.state IS NOT 'hidden'))`;
	if (input.after) {
		sql += ` AND (s.namespace_handle > ? OR (s.namespace_handle = ? AND s.name > ?))`;
		params.push(input.after.namespace, input.after.namespace, input.after.name);
	}
	sql += ` ORDER BY s.namespace_handle, s.name LIMIT ?`;
	params.push(input.limit);
	const rows = await all<ListingRow>(ctx.db, sql, ...params);
	const items = rows.map(toVisibleSkillVersion);
	const last = rows.at(-1);
	return rows.length === input.limit && last ? { items, next: { namespace: last.namespace_handle, name: last.name } } : { items };
}

/**
 * The live skill `@namespace/name` with its latest version, if the viewer can
 * see it (listed or not); null otherwise. Invisible, deleted, unpublished and
 * nonexistent skills are indistinguishable.
 */
export async function visibleSkillVersion(ctx: AppContext, namespace: string, name: string): Promise<VisibleSkillVersion | null> {
	const row = await first<ListingRow>(
		ctx.db,
		`SELECT ${LISTING_COLUMNS} FROM ${LISTING_FROM} WHERE s.namespace_handle = ? AND s.name = ? AND ${VISIBLE_TO_VIEWER}`,
		namespace,
		name,
		ctx.user.id,
		ctx.user.email,
	);
	return row ? toVisibleSkillVersion(row) : null;
}

// ---------------------------------------------------------------------------
// Usage counting

/**
 * Records the viewer's first read of this version's SKILL.md over MCP. Reads
 * by the owner are not recorded.
 */
export async function recordSkillUse(ctx: AppContext, skill: VisibleSkillVersion): Promise<void> {
	if (skill.owner_id === ctx.user.id) return;
	await stmt(
		ctx.db,
		"INSERT INTO skill_uses (user_id, skill_id, version, first_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, skill_id, version) DO NOTHING",
		ctx.user.id,
		skill.id,
		skill.version.version,
		nowIso(),
	).run();
}

/**
 * Distinct colleagues (not the current owner) who read SKILL.md over MCP, per
 * skill UUID. Only skills the viewer owns are counted; other ids are absent.
 */
export async function mcpUserCounts(ctx: AppContext, skillIds: string[]): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	for (const ids of chunks([...new Set(skillIds)])) {
		const rows = await all<{ id: string; n: number }>(
			ctx.db,
			`SELECT s.id, (SELECT COUNT(DISTINCT su.user_id) FROM skill_uses su WHERE su.skill_id = s.id AND su.user_id != s.owner_id) AS n
       FROM skills s WHERE s.id IN (${ids.map(() => "?").join(", ")}) AND s.owner_id = ?`,
			...ids,
			ctx.user.id,
		);
		for (const row of rows) out.set(row.id, row.n);
	}
	return out;
}

/** MCP users of one skill (owner's view): total distinct users and per version, newest first. */
export async function mcpUsageFor(ctx: AppContext, skill: Pick<SkillRow, "id" | "owner_id">): Promise<{ mcp_users: number; mcp_users_by_version: { version: number; users: number }[] }> {
	const [total, byVersion] = await Promise.all([
		first<{ n: number }>(ctx.db, "SELECT COUNT(DISTINCT user_id) AS n FROM skill_uses WHERE skill_id = ? AND user_id != ?", skill.id, skill.owner_id),
		all<{ version: number; users: number }>(
			ctx.db,
			"SELECT version, COUNT(*) AS users FROM skill_uses WHERE skill_id = ? AND user_id != ? GROUP BY version ORDER BY version DESC",
			skill.id,
			skill.owner_id,
		),
	]);
	return { mcp_users: total?.n ?? 0, mcp_users_by_version: byVersion };
}
