import type { CheckUpdatesResponse, FileDiff, InstalledSkillRef, ManifestEntry, UnavailableSkill as CoreUnavailableSkill, UpdateInfo } from "@shareskill/core/api";
import type { AppContext } from "../context.ts";
import { all, type SkillRow, type SkillVersionRow } from "../db.ts";
import { AppError } from "../errors.ts";
import { loadVisibleSkill } from "./skill-access.ts";
import { parseManifest, skillIdOf } from "./skills.ts";

/**
 * check_updates / POST /updates. For each installed `{id, version}`, returns
 * the newer versions the caller can see (changelogs, oldest first) and a
 * file-level diff between the installed and latest manifests. Skills the
 * caller can no longer see (deleted, unshared, made private, unknown) are
 * listed as `{id, status: "unavailable"}` with nothing else, exactly like an
 * id that never existed.
 */

/** `UnavailableSkill` from @shareskill/core/api. */
export type UnavailableSkill = CoreUnavailableSkill;

/** `CheckUpdatesResponse` from @shareskill/core/api, with `unavailable` always set. */
export type CheckUpdatesResult = CheckUpdatesResponse & { updates: UpdateInfo[]; unavailable: UnavailableSkill[] };

export function diffManifests(from: readonly ManifestEntry[], to: readonly ManifestEntry[]): FileDiff {
	const before = new Map(from.map((entry) => [entry.path, entry]));
	const after = new Map(to.map((entry) => [entry.path, entry]));
	const added: string[] = [];
	const removed: string[] = [];
	const modified: string[] = [];
	for (const [path, entry] of after) {
		const old = before.get(path);
		if (!old) added.push(path);
		else if (old.sha256 !== entry.sha256 || old.executable !== entry.executable) modified.push(path);
	}
	for (const path of before.keys()) if (!after.has(path)) removed.push(path);
	return { added: added.sort(), removed: removed.sort(), modified: modified.sort() };
}

async function resolveVisible(ctx: AppContext, id: string): Promise<SkillRow | null> {
	try {
		return await loadVisibleSkill(ctx, id);
	} catch (error) {
		if (error instanceof AppError && (error.code === "not_found" || error.code === "invalid_request")) return null;
		throw error;
	}
}

export async function checkUpdates(ctx: AppContext, input: { installed: InstalledSkillRef[] }): Promise<CheckUpdatesResult> {
	const result: CheckUpdatesResult = { updates: [], unavailable: [] };
	// De-duplicate by id, keeping the lowest installed version (the most out of date copy).
	const installed = new Map<string, number>();
	for (const ref of input.installed) installed.set(ref.id, Math.min(ref.version, installed.get(ref.id) ?? Infinity));

	const entries = [...installed];
	const resolved: (SkillRow | null)[] = [];
	for (let i = 0; i < entries.length; i += 25) {
		resolved.push(...(await Promise.all(entries.slice(i, i + 25).map(([id]) => resolveVisible(ctx, id)))));
	}

	for (const [index, [id, version]] of entries.entries()) {
		const skill = resolved[index];
		if (!skill) {
			result.unavailable.push({ id, status: "unavailable" });
			continue;
		}
		const latest = skill.latest_version ?? 0;
		if (latest <= version) continue;
		const rows = await all<Pick<SkillVersionRow, "version" | "changelog" | "created_at" | "manifest_json">>(
			ctx.db,
			"SELECT version, changelog, created_at, CASE WHEN version IN (?, ?) THEN manifest_json ELSE '[]' END AS manifest_json FROM skill_versions WHERE skill_id = ? AND version >= ? ORDER BY version",
			version,
			latest,
			skill.id,
			version,
		);
		const installedRow = rows.find((row) => row.version === version);
		const latestRow = rows.find((row) => row.version === latest);
		if (!latestRow) continue;
		result.updates.push({
			id: skillIdOf(skill),
			installed_version: version,
			latest_version: latest,
			versions: rows.filter((row) => row.version > version).map(({ version: v, changelog, created_at }) => ({ version: v, changelog, created_at })),
			// An installed version we have no record of diffs as "everything added".
			diff: diffManifests(installedRow ? parseManifest(installedRow) : [], parseManifest(latestRow)),
		});
	}
	return result;
}
