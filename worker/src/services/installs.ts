import type { Client, RecordInstallResponse, SkillStats, SkillStatsListResponse } from "@shareskill/core/api";
import { auditStatement } from "../audit.ts";
import type { AppContext } from "../context.ts";
import { all, batch, first, nowIso, run, stmt, type InstallRow, type SkillRow } from "../db.ts";
import { loadOwnedSkill, loadVisibleSkill } from "./skill-access.ts";
import { mcpUsageFor } from "./skill-list.ts";
import { loadVersion, skillIdOf } from "./skills.ts";

/**
 * Install records and owner-only install statistics.
 *
 * `installs` holds one row per (user, skill, client). Recording again is a
 * heartbeat: it moves `last_seen_at` and, if the version changed, `version`.
 * New installs and version changes are audited ("skill.installed");
 * pure heartbeats are not, to keep the audit log meaningful.
 */

export async function recordInstall(ctx: AppContext, input: { id: string; version: number; client: Client }): Promise<RecordInstallResponse> {
	const skill = await loadVisibleSkill(ctx, input.id);
	await loadVersion(ctx, skill, input.version);
	const now = nowIso();
	const existing = await first<InstallRow>(
		ctx.db,
		"SELECT * FROM installs WHERE user_id = ? AND skill_id = ? AND client = ?",
		ctx.user.id,
		skill.id,
		input.client,
	);
	if (existing && existing.version === input.version) {
		await run(ctx.db, "UPDATE installs SET last_seen_at = ? WHERE user_id = ? AND skill_id = ? AND client = ?", now, ctx.user.id, skill.id, input.client);
		return { ok: true };
	}
	await batch(ctx.db, [
		stmt(
			ctx.db,
			`INSERT INTO installs (user_id, skill_id, client, version, installed_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, skill_id, client) DO UPDATE SET version = excluded.version, last_seen_at = excluded.last_seen_at`,
			ctx.user.id,
			skill.id,
			input.client,
			input.version,
			now,
			now,
		),
		auditStatement(ctx, "skill.installed", {
			skillId: skill.id,
			detail: { id: skillIdOf(skill), version: input.version, client: input.client, ...(existing ? { previous_version: existing.version } : {}) },
		}),
	]);
	return { ok: true };
}

/** `SkillStats` from @shareskill/core/api, with the MCP usage fields the Worker always sets. */
export type SkillStatsResult = SkillStats & Required<Pick<SkillStats, "mcp_users" | "mcp_users_by_version">>;

async function statsFor(ctx: AppContext, skills: SkillRow[]): Promise<SkillStatsResult[]> {
	if (skills.length === 0) return [];
	const ids = skills.map((skill) => skill.id);
	const placeholders = ids.map(() => "?").join(", ");
	const [byVersion, byClient] = await Promise.all([
		all<{ skill_id: string; version: number; installs: number }>(
			ctx.db,
			`SELECT skill_id, version, COUNT(*) AS installs FROM installs WHERE skill_id IN (${placeholders}) GROUP BY skill_id, version ORDER BY version DESC`,
			...ids,
		),
		all<{ skill_id: string; client: Client; installs: number }>(
			ctx.db,
			`SELECT skill_id, client, COUNT(*) AS installs FROM installs WHERE skill_id IN (${placeholders}) GROUP BY skill_id, client ORDER BY installs DESC, client`,
			...ids,
		),
	]);
	const usage = await Promise.all(skills.map((skill) => mcpUsageFor(ctx, skill)));
	return skills.map((skill, index) => {
		const versions = byVersion.filter((row) => row.skill_id === skill.id).map(({ version, installs }) => ({ version, installs }));
		const clients = byClient.filter((row) => row.skill_id === skill.id).map(({ client, installs }) => ({ client, installs }));
		return {
			id: skillIdOf(skill),
			total_installs: versions.reduce((sum, row) => sum + row.installs, 0),
			by_version: versions,
			by_client: clients,
			...usage[index]!,
		};
	});
}

/** skill_stats(id) / GET /skills/:ns/:name/stats: owner only. */
export async function skillStats(ctx: AppContext, input: { id: string }): Promise<SkillStatsResult> {
	const skill = await loadOwnedSkill(ctx, input.id);
	const [stats] = await statsFor(ctx, [skill]);
	return stats!;
}

/** skill_stats() with no id / GET /stats: every live skill the caller owns. */
export async function listSkillStats(ctx: AppContext): Promise<SkillStatsListResponse & { skills: SkillStatsResult[] }> {
	const owned = await all<SkillRow>(ctx.db, "SELECT * FROM skills WHERE owner_id = ? AND deleted_at IS NULL ORDER BY namespace_handle, name", ctx.user.id);
	const stats: SkillStatsResult[] = [];
	// Chunk to stay well under D1's bound-parameter limit.
	for (let i = 0; i < owned.length; i += 50) stats.push(...(await statsFor(ctx, owned.slice(i, i + 50))));
	return { skills: stats };
}
