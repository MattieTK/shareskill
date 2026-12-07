import { sha256Hex, STORED_BUNDLE_READ_LIMITS, unpackBundle, type FileKind, type ManifestEntry } from "@shareskill/core";
import type { AppContext } from "../context.ts";
import type { SkillVersionRow } from "../db.ts";
import { AppError } from "../errors.ts";
import type { VisibleSkillVersion } from "./skill-list.ts";

/**
 * File contents of a published version for the MCP Skills extension
 * (docs/SPEC.md §13.2 "Content").
 *
 * - Callers pass a `VisibleSkillVersion`, which only `skill-list.ts` hands
 *   out after the `VISIBLE_TO_VIEWER` check. So authorization always happens
 *   before anything here touches the cache or R2.
 * - Files come from the version's R2 bundle, unpacked with @shareskill/core.
 *   The bundle's sha256 must equal the version's, and every file's sha256 and
 *   size must equal the manifest's (the manifest is what clients verify
 *   against); otherwise nothing from that bundle is served.
 * - Unpacked bundles are cached with the Cache API under the bundle's content
 *   hash (one entry per version). A cache key can only be computed from a
 *   manifest the caller was authorized to read, and a cached file is
 *   re-hashed before it is served.
 */

/** Per-skill limits of the MCP Skills extension (`SKILL_LIMITS` in the SDK). Skills over them are not served through it. */
export const MCP_SKILL_LIMITS = { files: 512, bytes: 16 * 1024 * 1024 } as const;

/** Cache lifetime of an unpacked bundle. Content-addressed, so it never goes stale. */
const BUNDLE_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface SkillFileContent {
	path: string;
	data: Uint8Array;
	kind: FileKind;
}

export function manifestOf(version: Pick<SkillVersionRow, "manifest_json">): ManifestEntry[] {
	return JSON.parse(version.manifest_json) as ManifestEntry[];
}

/** Whether the version fits the extension's per-skill limits (file count and total bytes). */
export function withinMcpLimits(manifest: readonly ManifestEntry[]): boolean {
	const bytes = manifest.reduce((sum, entry) => sum + entry.size, 0);
	return manifest.length <= MCP_SKILL_LIMITS.files && bytes <= MCP_SKILL_LIMITS.bytes;
}

// ---------------------------------------------------------------------------
// Cache entry format: u32 header length (big endian), JSON header, file bytes.

interface CachedHeader {
	v: 1;
	files: { path: string; kind: FileKind; offset: number; size: number }[];
}

function encodeEntry(files: readonly SkillFileContent[]): Uint8Array {
	let offset = 0;
	const header: CachedHeader = {
		v: 1,
		files: files.map((file) => {
			const entry = { path: file.path, kind: file.kind, offset, size: file.data.byteLength };
			offset += file.data.byteLength;
			return entry;
		}),
	};
	const headerBytes = new TextEncoder().encode(JSON.stringify(header));
	const out = new Uint8Array(4 + headerBytes.byteLength + offset);
	new DataView(out.buffer).setUint32(0, headerBytes.byteLength);
	out.set(headerBytes, 4);
	let at = 4 + headerBytes.byteLength;
	for (const file of files) {
		out.set(file.data, at);
		at += file.data.byteLength;
	}
	return out;
}

function decodeEntry(bytes: Uint8Array, path: string): SkillFileContent | null {
	if (bytes.byteLength < 4) return null;
	const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
	if (4 + headerLength > bytes.byteLength) return null;
	let header: CachedHeader;
	try {
		header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength))) as CachedHeader;
	} catch {
		return null;
	}
	if (header?.v !== 1 || !Array.isArray(header.files)) return null;
	const entry = header.files.find((file) => file.path === path);
	if (!entry) return null;
	const start = 4 + headerLength + entry.offset;
	if (start + entry.size > bytes.byteLength) return null;
	return { path, kind: entry.kind, data: bytes.slice(start, start + entry.size) };
}

function cacheKey(ctx: AppContext, bundleSha256: string): Request {
	// Content-addressed: the same bundle has the same key for every viewer. Only
	// reachable after authorization (the hash comes from an authorized row).
	return new Request(`${ctx.origin}/__shareskill/cache/bundle-files/v1/${bundleSha256}`);
}

function openCache(): Cache | null {
	try {
		return (globalThis as { caches?: CacheStorage & { default?: Cache } }).caches?.default ?? null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------

/**
 * One file of `skill`'s latest version, by its path in the manifest; null if
 * the version has no such file. Throws `internal` if the stored bundle does
 * not match the version (never served).
 */
export async function readSkillFile(ctx: AppContext, skill: VisibleSkillVersion, path: string): Promise<SkillFileContent | null> {
	const version = skill.version;
	const entry = manifestOf(version).find((file) => file.path === path);
	if (!entry) return null;

	const cache = openCache();
	const key = cacheKey(ctx, version.sha256);
	if (cache) {
		try {
			const hit = await cache.match(key);
			if (hit) {
				const file = decodeEntry(new Uint8Array(await hit.arrayBuffer()), path);
				if (file && file.data.byteLength === entry.size && (await sha256Hex(file.data)) === entry.sha256) return file;
				console.warn("skill file cache entry did not verify; reading the bundle", { sha256: version.sha256 });
			}
		} catch (error) {
			console.warn("skill file cache read failed", error);
		}
	}

	const files = await loadVerifiedBundle(ctx, version);
	if (cache) {
		try {
			await cache.put(
				key,
				new Response(encodeEntry(files), {
					headers: { "Content-Type": "application/octet-stream", "Cache-Control": `max-age=${BUNDLE_CACHE_TTL_SECONDS}` },
				}),
			);
		} catch (error) {
			console.warn("skill file cache write failed", error);
		}
	}
	return files.find((file) => file.path === path) ?? null;
}

/** Reads, unpacks and verifies a version's bundle against its sha256 and manifest. */
async function loadVerifiedBundle(ctx: AppContext, version: SkillVersionRow): Promise<SkillFileContent[]> {
	const object = await ctx.env.BUNDLES.get(version.r2_key);
	if (!object) throw new AppError("internal", "This skill's bundle is missing from storage");
	const bytes = new Uint8Array(await object.arrayBuffer());
	if ((await sha256Hex(bytes)) !== version.sha256) {
		console.error("stored bundle does not match its version sha256", { skill_id: version.skill_id, version: version.version });
		throw new AppError("internal", "This skill's stored bundle failed verification and is not served");
	}
	let unpacked;
	try {
		unpacked = await unpackBundle(bytes, STORED_BUNDLE_READ_LIMITS);
	} catch (error) {
		console.error("stored bundle failed to unpack", { skill_id: version.skill_id, version: version.version, error: String(error) });
		throw new AppError("internal", "This skill's stored bundle failed verification and is not served");
	}
	const manifest = new Map(manifestOf(version).map((entry) => [entry.path, entry]));
	if (manifest.size !== unpacked.files.length) {
		throw new AppError("internal", "This skill's stored bundle does not match its manifest and is not served");
	}
	for (const file of unpacked.files) {
		const expected = manifest.get(file.path);
		if (!expected || expected.size !== file.data.byteLength || expected.sha256 !== (await sha256Hex(file.data))) {
			console.error("stored bundle file does not match the manifest", { skill_id: version.skill_id, version: version.version, path: file.path });
			throw new AppError("internal", "This skill's stored bundle does not match its manifest and is not served");
		}
	}
	return unpacked.files.map((file) => ({ path: file.path, data: file.data, kind: file.kind }));
}
