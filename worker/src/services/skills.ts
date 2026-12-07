import { allowedToolsString, formatSkillId, STORED_BUNDLE_READ_LIMITS, unpackBundle, type BundleFile } from "@shareskill/core";
import type {
	Access,
	DownloadResponse,
	ManifestEntry,
	SearchScope,
	SearchSkillsResponse,
	SkillDetail,
	SkillSummary,
	UserRef,
	VersionInfo,
} from "@shareskill/core/api";
import type { AppContext } from "../context.ts";
import { all, first, VISIBLE_TO_VIEWER, type SkillRow, type SkillVersionRow, type SqlValue } from "../db.ts";
import { AppError } from "../errors.ts";
import { issueDownloadUrl } from "./bundles.ts";
import { loadVisibleSkill } from "./skill-access.ts";
import { listPrefsFor, withListed } from "./skill-list.ts";

/**
 * Read side of the skill lifecycle: search, detail, file contents and signed
 * downloads. Every caller-supplied id goes through `loadVisibleSkill`, and
 * search applies `VISIBLE_TO_VIEWER` directly, so nothing here returns a skill
 * the viewer cannot see.
 */

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;

interface OwnerColumns {
	owner_handle: string;
	owner_email: string;
	owner_display_name: string | null;
}

type SkillWithOwner = SkillRow & OwnerColumns & { install_count: number | null };

export function skillIdOf(row: Pick<SkillRow, "namespace_handle" | "name">): string {
	return formatSkillId(row.namespace_handle, row.name);
}

export function accessFor(ctx: AppContext, row: Pick<SkillRow, "owner_id" | "visibility">): Access {
	if (row.owner_id === ctx.user.id) return "owner";
	if (row.visibility === "company") return "company";
	return "shared_with_you";
}

function userRef(handle: string, email: string, displayName: string | null): UserRef {
	return { handle, email, display_name: displayName };
}

function toSummary(ctx: AppContext, row: SkillWithOwner): SkillSummary {
	const summary: SkillSummary = {
		id: skillIdOf(row),
		namespace: row.namespace_handle,
		name: row.name,
		description: row.description,
		author: userRef(row.owner_handle, row.owner_email, row.owner_display_name),
		visibility: row.visibility,
		access: accessFor(ctx, row),
		latest_version: row.latest_version,
		updated_at: row.updated_at,
	};
	if (row.owner_id === ctx.user.id) summary.install_count = row.install_count ?? 0;
	return summary;
}

const SUMMARY_COLUMNS = `s.*, u.handle AS owner_handle, u.email AS owner_email, u.display_name AS owner_display_name,
  CASE WHEN s.owner_id = ? THEN (SELECT COUNT(*) FROM installs i WHERE i.skill_id = s.id) END AS install_count`;

/** Summary for a row the caller already resolved through skill-access. */
export async function summarize(ctx: AppContext, row: SkillRow): Promise<SkillSummary> {
	const enriched = await first<SkillWithOwner>(
		ctx.db,
		`SELECT ${SUMMARY_COLUMNS} FROM skills s JOIN users u ON u.id = s.owner_id WHERE s.id = ?`,
		ctx.user.id,
		row.id,
	);
	if (!enriched) throw new AppError("not_found", `No skill ${skillIdOf(row)} that you can access`);
	return toSummary(ctx, enriched);
}

// ---------------------------------------------------------------------------
// Search

/**
 * Turns free text into a safe FTS5 query: only letter/digit runs survive,
 * each is double-quoted (so FTS operators, column filters and quotes in the
 * input are inert), terms are ANDed and the last one is a prefix match.
 * Returns null when nothing searchable is left.
 */
export function toFtsQuery(text: string): string | null {
	const terms = (text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 16).map((term) => term.slice(0, 64));
	if (terms.length === 0) return null;
	return terms.map((term, i) => `"${term}"${i === terms.length - 1 ? "*" : ""}`).join(" ");
}

export interface SearchSkillsInput {
	q?: string;
	scope?: SearchScope;
	limit?: number;
}

/** search_skills / GET /skills: FTS5 when `q` has terms, otherwise most recently updated first. */
export async function searchSkills(ctx: AppContext, input: SearchSkillsInput): Promise<SearchSkillsResponse> {
	const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), 1), MAX_SEARCH_LIMIT);
	const match = input.q ? toFtsQuery(input.q) : null;
	const params: SqlValue[] = [ctx.user.id];
	let sql = `SELECT ${SUMMARY_COLUMNS} FROM skills s JOIN users u ON u.id = s.owner_id`;
	if (match) sql += ` JOIN skills_fts ON skills_fts.skill_id = s.id`;
	sql += ` WHERE ${VISIBLE_TO_VIEWER} AND s.latest_version IS NOT NULL`;
	params.push(ctx.user.id, ctx.user.email);
	if (match) {
		sql += ` AND skills_fts MATCH ?`;
		params.push(match);
	}
	switch (input.scope ?? "all") {
		case "mine":
			sql += ` AND s.owner_id = ?`;
			params.push(ctx.user.id);
			break;
		case "shared_with_me":
			sql += ` AND s.owner_id != ? AND s.visibility = 'people'`;
			params.push(ctx.user.id);
			break;
		case "company":
			sql += ` AND s.visibility = 'company'`;
			break;
		case "all":
			break;
	}
	sql += match ? ` ORDER BY bm25(skills_fts), s.updated_at DESC` : ` ORDER BY s.updated_at DESC`;
	sql += ` LIMIT ?`;
	params.push(limit);
	const rows = await all<SkillWithOwner>(ctx.db, sql, ...params);
	const listed = await withListed(ctx, rows, (row) => row.id);
	return { skills: listed.map((row) => ({ ...toSummary(ctx, row), listed: row.listed })) };
}

// ---------------------------------------------------------------------------
// Versions and bundles

type VersionWithPublisher = SkillVersionRow & { pub_handle: string | null; pub_email: string | null; pub_display_name: string | null };

function toVersionInfo(row: VersionWithPublisher): VersionInfo {
	const info: VersionInfo = {
		version: row.version,
		sha256: row.sha256,
		size_bytes: row.size_bytes,
		file_count: row.file_count,
		changelog: row.changelog,
		created_at: row.created_at,
	};
	if (row.pub_handle && row.pub_email) info.published_by = userRef(row.pub_handle, row.pub_email, row.pub_display_name);
	return info;
}

export async function listVersions(ctx: AppContext, skillId: string): Promise<VersionWithPublisher[]> {
	return all<VersionWithPublisher>(
		ctx.db,
		`SELECT v.*, u.handle AS pub_handle, u.email AS pub_email, u.display_name AS pub_display_name
     FROM skill_versions v LEFT JOIN users u ON u.id = v.published_by
     WHERE v.skill_id = ? ORDER BY v.version DESC`,
		skillId,
	);
}

export async function versionInfo(ctx: AppContext, skillId: string, version: number): Promise<VersionInfo> {
	const row = await first<VersionWithPublisher>(
		ctx.db,
		`SELECT v.*, u.handle AS pub_handle, u.email AS pub_email, u.display_name AS pub_display_name
     FROM skill_versions v LEFT JOIN users u ON u.id = v.published_by WHERE v.skill_id = ? AND v.version = ?`,
		skillId,
		version,
	);
	if (!row) throw new AppError("not_found", `Version ${version} not found`);
	return toVersionInfo(row);
}

/** The requested version (default: latest) of a skill the caller can already see. */
export async function loadVersion(ctx: AppContext, skill: SkillRow, version?: number): Promise<SkillVersionRow> {
	const wanted = version ?? skill.latest_version;
	if (!wanted) throw new AppError("not_found", `${skillIdOf(skill)} has no published versions`);
	const row = await first<SkillVersionRow>(ctx.db, "SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?", skill.id, wanted);
	if (!row) throw new AppError("not_found", `${skillIdOf(skill)} has no version ${wanted}`);
	return row;
}

export function parseManifest(row: Pick<SkillVersionRow, "manifest_json">): ManifestEntry[] {
	return JSON.parse(row.manifest_json) as ManifestEntry[];
}

export function parseFrontmatter(row: Pick<SkillVersionRow, "frontmatter_json">): Record<string, unknown> {
	return JSON.parse(row.frontmatter_json) as Record<string, unknown>;
}

export function flagsFor(row: Pick<SkillVersionRow, "manifest_json" | "frontmatter_json">): { executables: string[]; allowed_tools?: string } {
	const executables = parseManifest(row)
		.filter((entry) => entry.executable)
		.map((entry) => entry.path);
	const allowed = allowedToolsString(parseFrontmatter(row));
	return allowed !== undefined ? { executables, allowed_tools: allowed } : { executables };
}

/** Reads and unpacks a stored bundle (stored bytes were validated at publish; unpacking re-checks them). */
export async function readBundleFiles(ctx: AppContext, version: SkillVersionRow): Promise<BundleFile[]> {
	const object = await ctx.env.BUNDLES.get(version.r2_key);
	if (!object) throw new AppError("internal", "Bundle is missing from storage");
	const bytes = new Uint8Array(await object.arrayBuffer());
	// Validated at publish; older bundles may be up to the pre-v1.1 20 MiB limit.
	return (await unpackBundle(bytes, STORED_BUNDLE_READ_LIMITS)).files;
}

// ---------------------------------------------------------------------------
// get_skill / GET /skills/:ns/:name

export async function getSkill(ctx: AppContext, input: { id: string; version?: number }): Promise<SkillDetail> {
	const skill = await loadVisibleSkill(ctx, input.id);
	const versions = await listVersions(ctx, skill.id);
	const wanted = input.version ?? skill.latest_version;
	const current = versions.find((row) => row.version === wanted);
	if (!current) throw new AppError("not_found", `${skillIdOf(skill)} has no version ${wanted}`);
	const files = await readBundleFiles(ctx, current);
	const skillMd = files.find((file) => file.path === "SKILL.md");
	const detail: SkillDetail = {
		...(await summarize(ctx, skill)),
		version: current.version,
		created_at: skill.created_at,
		frontmatter: parseFrontmatter(current),
		manifest: parseManifest(current),
		skill_md: skillMd ? new TextDecoder().decode(skillMd.data) : "",
		flags: flagsFor(current),
		versions: versions.map(toVersionInfo),
		listed: (await listPrefsFor(ctx, [skill.id])).get(skill.id)?.listed ?? false,
	};
	if (skill.owner_id === ctx.user.id) {
		const grants = await all<{ email: string }>(ctx.db, "SELECT email FROM grants WHERE skill_id = ? ORDER BY email", skill.id);
		detail.grants = grants.map((grant) => grant.email);
	}
	return detail;
}

// ---------------------------------------------------------------------------
// use_skill_in_chat

export const CHAT_CONTENT_CAP_BYTES = 200 * 1024;

export interface SkillTextFiles {
	id: string;
	version: number;
	files: { path: string; text: string }[];
	omitted: { path: string; reason: "binary" | "size_cap"; size: number }[];
}

/**
 * Text files of a skill version for clients without a filesystem. SKILL.md
 * comes first, then the rest by path, until `CHAT_CONTENT_CAP_BYTES` is used;
 * images and files that don't fit are listed in `omitted`.
 */
export async function getSkillTextFiles(ctx: AppContext, input: { id: string; version?: number }): Promise<SkillTextFiles> {
	const skill = await loadVisibleSkill(ctx, input.id);
	const version = await loadVersion(ctx, skill, input.version);
	const files = (await readBundleFiles(ctx, version)).sort((a, b) =>
		a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	);
	const result: SkillTextFiles = { id: skillIdOf(skill), version: version.version, files: [], omitted: [] };
	let used = 0;
	const decoder = new TextDecoder();
	for (const file of files) {
		if (file.kind !== "text") {
			result.omitted.push({ path: file.path, reason: "binary", size: file.size });
			continue;
		}
		if (used + file.size > CHAT_CONTENT_CAP_BYTES) {
			result.omitted.push({ path: file.path, reason: "size_cap", size: file.size });
			continue;
		}
		used += file.size;
		result.files.push({ path: file.path, text: decoder.decode(file.data) });
	}
	return result;
}

// ---------------------------------------------------------------------------
// install_skill / POST /skills/:ns/:name/download

export async function createDownload(ctx: AppContext, input: { id: string; version?: number }): Promise<DownloadResponse> {
	const skill = await loadVisibleSkill(ctx, input.id);
	const version = await loadVersion(ctx, skill, input.version);
	const { url, expires_at } = await issueDownloadUrl(ctx.env, {
		origin: ctx.origin,
		userId: ctx.user.id,
		skillId: skill.id,
		version: version.version,
		sha256: version.sha256,
	});
	return {
		id: skillIdOf(skill),
		url,
		sha256: version.sha256,
		version: version.version,
		manifest: parseManifest(version),
		flags: flagsFor(version),
		expires_at,
	};
}
