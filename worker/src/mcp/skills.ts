import type { Skill, SkillReadResult, SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import type { ManifestEntry } from "@shareskill/core";
import type { AppContext } from "../context.ts";
import { manifestOf, readSkillFile, withinMcpLimits } from "../services/skill-files.ts";
import { listedSkillsPage, recordSkillUse, visibleSkillVersion, type ListingPosition, type VisibleSkillVersion } from "../services/skill-list.ts";
import { accessFor, parseFrontmatter, skillIdOf } from "../services/skills.ts";
import { SHARESKILL_SKILL_NAME, shareskillSkillFile } from "../services/shareskill-skill.ts";

/**
 * The MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`;
 * docs/SPEC.md §13.2), served from the signed-in user's view of shareskill.
 *
 * - URIs: `skill://<host>/<handle>/<name>/<path>`, `<host>` = the hostname of
 *   the service origin (PUBLIC_URL in production). Path segments are
 *   percent-encoded.
 * - `skills/list`: the viewer's MCP skill list (src/services/skill-list.ts).
 * - `skills/get`, `resources/read`: any skill the viewer can see, listed or
 *   not. Every call resolves the skill through `visibleSkillVersion` (the
 *   `VISIBLE_TO_VIEWER` predicate) first; an invisible, deleted or unknown
 *   skill is "not served" (the SDK's standard not-found errors) either way.
 * - Only the latest version is served; entries list its manifest.
 * - Skills over the extension's limits (512 files / 16 MiB; only possible for
 *   bundles published before v1.1) are not served through the extension at
 *   all, with a log line. They stay available through the tools and the CLI.
 * - Reading a version's `SKILL.md` records the reader in `skill_uses`
 *   (owners excluded).
 * - Built-in: `skill://<host>/_builtin/shareskill/SKILL.md`, the shareskill
 *   skill itself (docs/SPEC.md §15; src/services/shareskill-skill.ts). It is
 *   always first in every signed-in user's list (skill_list_prefs don't apply),
 *   read-only, a single file, its digest computed from the filled content,
 *   and its reads are not counted. `_builtin` can't be a handle (handles are
 *   `[a-z0-9-]`), and nothing else under it resolves.
 */

export const SKILLS_PAGE_SIZE = 100;
/** `ttlMs` for every skills result (lists, entries, file reads). See README "Skills over MCP" for why reads aren't longer. */
export const SKILLS_CACHE_TTL_MS = 60_000;
const META_PREFIX = "io.shareskill/";
/** First path segment of built-in skills. Never a handle: handles are `[a-z0-9-]`. */
export const BUILTIN_NAMESPACE = "_builtin";

export function skillBaseUri(origin: string): string {
	return `skill://${new URL(origin).hostname}/`;
}

function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

export function skillFileUri(base: string, skill: Pick<VisibleSkillVersion, "namespace_handle" | "name">, path: string): string {
	return `${base}${encodeURIComponent(skill.namespace_handle)}/${encodeURIComponent(skill.name)}/${encodePath(path)}`;
}

/** `{namespace, name, path}` of a skill URI under `base`, or null if it isn't one. */
export function parseSkillUri(base: string, uri: string): { namespace: string; name: string; path: string } | null {
	if (!uri.toLowerCase().startsWith(base.toLowerCase())) return null;
	const rest = uri.slice(base.length).replace(/[?#].*$/, "");
	const parts = rest.split("/");
	if (parts.length < 3) return null;
	let segments: string[];
	try {
		segments = parts.map((part) => decodeURIComponent(part));
	} catch {
		return null;
	}
	if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("/"))) return null;
	const [namespace, name, ...path] = segments;
	return { namespace: namespace!, name: name!, path: path.join("/") };
}

function cursorOf(position: ListingPosition): string {
	return btoa(JSON.stringify([position.namespace, position.name])).replace(/=+$/, "");
}

function positionOf(cursor: string | undefined): ListingPosition | undefined {
	if (cursor === undefined) return undefined;
	try {
		const value = JSON.parse(atob(cursor)) as unknown;
		if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
			return { namespace: value[0], name: value[1] };
		}
	} catch {
		// fall through
	}
	return { namespace: "￿", name: "" }; // unknown cursor: an empty page
}

function fileMimeType(path: string): string | undefined {
	const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "";
	switch (ext) {
		case "md":
		case "markdown":
			return "text/markdown";
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "gif":
			return "image/gif";
		case "webp":
			return "image/webp";
		case "svg":
			return "image/svg+xml";
		default:
			return undefined;
	}
}

/** Builds a skill entry, or null (with a log line) if the version is over the extension's limits. */
export function skillEntry(ctx: AppContext, base: string, skill: VisibleSkillVersion): Skill | null {
	const manifest: ManifestEntry[] = manifestOf(skill.version);
	if (!withinMcpLimits(manifest)) {
		console.warn("skill over the MCP Skills extension limits is not served through it", {
			skill_id: skill.id,
			version: skill.version.version,
			files: manifest.length,
		});
		return null;
	}
	return {
		uri: skillFileUri(base, skill, "SKILL.md"),
		frontmatter: parseFrontmatter(skill.version) as Skill["frontmatter"],
		resources: manifest.map((entry) => ({ uri: skillFileUri(base, skill, entry.path), digest: `sha256:${entry.sha256}`, size: entry.size })),
		_meta: {
			[`${META_PREFIX}id`]: skillIdOf(skill),
			[`${META_PREFIX}version`]: skill.version.version,
			[`${META_PREFIX}latest_version`]: skill.latest_version,
			...(skill.pinned_version !== null ? { [`${META_PREFIX}pinned_version`]: skill.pinned_version } : {}),
			[`${META_PREFIX}auto_update`]: skill.auto_update,
			[`${META_PREFIX}update_available`]: skill.latest_version !== null && skill.version.version < skill.latest_version,
			[`${META_PREFIX}author_handle`]: skill.owner_handle,
			[`${META_PREFIX}access`]: accessFor(ctx, skill),
			[`${META_PREFIX}updated_at`]: skill.updated_at,
		},
	};
}

/** The built-in shareskill skill's entry for `origin` (one file: its filled SKILL.md). */
export async function builtinSkillEntry(origin: string): Promise<Skill> {
	const file = await shareskillSkillFile(origin);
	const uri = `${skillBaseUri(origin)}${BUILTIN_NAMESPACE}/${SHARESKILL_SKILL_NAME}/SKILL.md`;
	return {
		uri,
		frontmatter: file.frontmatter as Skill["frontmatter"],
		resources: [{ uri, digest: `sha256:${file.sha256}`, size: file.size }],
		_meta: { [`${META_PREFIX}builtin`]: true },
	};
}

/** Whether a parsed skill URI is the built-in shareskill skill's SKILL.md (the only thing under `_builtin`). */
function isBuiltinSkillMd(parsed: { namespace: string; name: string; path: string }): boolean {
	return parsed.namespace === BUILTIN_NAMESPACE && parsed.name === SHARESKILL_SKILL_NAME && parsed.path === "SKILL.md";
}

/**
 * The `SkillSource` for one request. `context()` returns the signed-in user's
 * AppContext (it throws if the account no longer exists).
 */
export function shareskillSkillSource(context: () => Promise<AppContext>): SkillSource {
	/** Resolves a URI to a skill the viewer can see (authorization first), or null. */
	async function resolve(uri: string): Promise<{ ctx: AppContext; base: string; skill: VisibleSkillVersion; path: string } | null> {
		const ctx = await context();
		const base = skillBaseUri(ctx.origin);
		const parsed = parseSkillUri(base, uri);
		if (!parsed || parsed.namespace === BUILTIN_NAMESPACE) return null;
		const skill = await visibleSkillVersion(ctx, parsed.namespace, parsed.name);
		if (!skill || !withinMcpLimits(manifestOf(skill.version))) return null;
		return { ctx, base, skill, path: parsed.path };
	}

	/** The built-in entry if `uri` names it (for the signed-in user only), else undefined. */
	async function builtin(uri: string): Promise<{ ctx: AppContext } | undefined> {
		const ctx = await context();
		const parsed = parseSkillUri(skillBaseUri(ctx.origin), uri);
		return parsed && isBuiltinSkillMd(parsed) ? { ctx } : undefined;
	}

	return {
		async list({ cursor }) {
			const ctx = await context();
			const base = skillBaseUri(ctx.origin);
			const page = await listedSkillsPage(ctx, { after: positionOf(cursor), limit: SKILLS_PAGE_SIZE });
			const skills = page.items.map((skill) => skillEntry(ctx, base, skill)).filter((entry): entry is Skill => entry !== null);
			// The built-in skill leads the first page, whatever the user's list prefs.
			if (cursor === undefined) skills.unshift(await builtinSkillEntry(ctx.origin));
			return page.next ? { skills, nextCursor: cursorOf(page.next) } : { skills };
		},

		async get(uri) {
			const own = await builtin(uri);
			if (own) return builtinSkillEntry(own.ctx.origin);
			const found = await resolve(uri);
			if (!found || found.path !== "SKILL.md") return undefined;
			return skillEntry(found.ctx, found.base, found.skill) ?? undefined;
		},

		async read(uri): Promise<SkillReadResult | undefined> {
			const own = await builtin(uri);
			if (own) return { text: (await shareskillSkillFile(own.ctx.origin)).text, mimeType: "text/markdown" };
			const found = await resolve(uri);
			if (!found) return undefined;
			const file = await readSkillFile(found.ctx, found.skill, found.path);
			if (!file) return undefined;
			if (file.path === "SKILL.md") await recordSkillUse(found.ctx, found.skill);
			const mimeType = fileMimeType(file.path);
			if (file.kind === "text") {
				// Lossless: stored text is strict UTF-8; keep a BOM so the bytes (and digest) round-trip.
				const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.data);
				return mimeType ? { text, mimeType } : { text };
			}
			return mimeType ? { bytes: file.data, mimeType } : { bytes: file.data };
		},
	};
}

/** The extension instance for one request (attach it to that request's McpServer). */
export function skillsExtensionFor(context: () => Promise<AppContext>, origin: string): SkillsExtension {
	return new SkillsExtension({
		source: shareskillSkillSource(context),
		baseUri: skillBaseUri(origin),
		cacheHint: { ttlMs: SKILLS_CACHE_TTL_MS, cacheScope: "private" },
		onWarning: (warning) => console.warn("skills extension", warning),
	});
}
