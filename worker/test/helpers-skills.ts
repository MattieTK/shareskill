import { gzip, packBundle, utf8Encode, writeTar, type BundleInputFile } from "@skillshare/core";
import type { InlineFile } from "@skillshare/core/api";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { createAppContext, userFromRow, type AppContext } from "../src/context.ts";
import { first, run, type UserRow } from "../src/db.ts";
import { apiFetch, McpTestSession, signIn, workerFetch } from "./helpers.ts";

/**
 * Helpers for the skill lifecycle tests (publish, search, install, updates).
 *
 *   const alice = await signInUser("alice@example.com");      // token + AppContext
 *   await publishViaRest(alice.token, skillFiles("pdf-tools")); // upload slot flow
 *   const mcp = await McpTestSession.connect(alice.token);
 *   await callToolJson(mcp, "publish_skill", { files: inlineFiles(skillFiles("x")) });
 */

export interface TestUser {
	email: string;
	token: string;
	ctx: AppContext;
}

export async function signInUser(email: string): Promise<TestUser> {
	const { accessToken } = await signIn(email);
	const row = await first<UserRow>(env.DB, "SELECT * FROM users WHERE email = ?", email);
	return { email, token: accessToken, ctx: createAppContext(env, userFromRow(row!)) };
}

/** A GitHub-token-shaped string the scanner flags (built at runtime so this file holds no literal token). */
export const FAKE_GITHUB_TOKEN = ["ghp", "R8f2Kq9LmZ3xT7vB1nW4yH6jD0sPcAe5Gu2V"].join("_");

export interface SkillSpec {
	description?: string;
	body?: string;
	extra?: Record<string, string>;
	executables?: string[];
	binary?: Record<string, Uint8Array>;
}

/** Files of a valid skill as bundle input. */
export function skillFiles(name: string, spec: SkillSpec = {}): BundleInputFile[] {
	const description = spec.description ?? `Helps with ${name} tasks in a predictable way.`;
	const skillMd = `---\nname: ${name}\ndescription: ${description}\n---\n\n${spec.body ?? `# ${name}\n\nSee [the guide](references/guide.md).\n`}`;
	const files: Record<string, string> = { "SKILL.md": skillMd, "references/guide.md": `# Guide for ${name}\n\nStep one.\n`, ...spec.extra };
	const out: BundleInputFile[] = Object.entries(files).map(([path, text]) => ({
		path,
		data: utf8Encode(text),
		executable: spec.executables?.includes(path) ?? false,
	}));
	for (const [path, data] of Object.entries(spec.binary ?? {})) out.push({ path, data });
	return out;
}

/** BundleInputFile[] → MCP inline files (text as `content`, binary as `content_base64`). */
export function inlineFiles(files: BundleInputFile[]): InlineFile[] {
	return files.map((file) => {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
		let content: string | undefined;
		try {
			content = text.decode(file.data);
		} catch {
			content = undefined;
		}
		const base: InlineFile =
			content !== undefined && !/\.(png|jpe?g|gif|webp)$/.test(file.path)
				? { path: file.path, content }
				: { path: file.path, content_base64: btoa(String.fromCharCode(...file.data)) };
		return file.executable ? { ...base, executable: true } : base;
	});
}

/** A minimal valid PNG (1×1). */
export const TINY_PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
	(c) => c.charCodeAt(0),
);

export function packFiles(files: BundleInputFile[]): Promise<Uint8Array> {
	return packBundle(files);
}

/** A gzipped tar with arbitrary (unvalidated) paths, e.g. `../evil.md`. */
export async function rawTarGz(entries: { path: string; text: string; mode?: number }[]): Promise<Uint8Array> {
	return gzip(writeTar(entries.map((entry) => ({ path: entry.path, data: utf8Encode(entry.text), mode: entry.mode ?? 0o644 }))));
}

/** A gzipped tar whose entry `linkPath` is a symlink to `target` (plus the given regular files). */
export async function tarGzWithSymlink(files: { path: string; text: string }[], linkPath: string, target: string): Promise<Uint8Array> {
	const tar = writeTar([...files.map((file) => ({ path: file.path, data: utf8Encode(file.text), mode: 0o644 })), { path: linkPath, data: new Uint8Array(0), mode: 0o777 }]);
	// The symlink entry's header is the last header before the two zero end blocks.
	let offset = 0;
	let linkHeader = -1;
	while (offset + 512 <= tar.length && tar[offset] !== 0) {
		const size = parseInt(new TextDecoder().decode(tar.subarray(offset + 124, offset + 136)).replace(/\0.*$/, "").trim() || "0", 8);
		const name = new TextDecoder().decode(tar.subarray(offset, offset + 100)).replace(/\0.*$/, "");
		if (name === linkPath) linkHeader = offset;
		offset += 512 + Math.ceil(size / 512) * 512;
	}
	expect(linkHeader).toBeGreaterThanOrEqual(0);
	tar[linkHeader + 156] = "2".charCodeAt(0);
	tar.set(utf8Encode(target), linkHeader + 157);
	tar.fill(0x20, linkHeader + 148, linkHeader + 156);
	let sum = 0;
	for (let i = linkHeader; i < linkHeader + 512; i++) sum += tar[i]!;
	tar.set(utf8Encode(`${sum.toString(8).padStart(6, "0")}\0 `), linkHeader + 148);
	return gzip(tar);
}

export async function jsonOf<T = Record<string, unknown>>(response: Response): Promise<T> {
	return (await response.json()) as T;
}

export function postJson(path: string, token: string, body: unknown): Promise<Response> {
	return apiFetch(path, token, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export interface UploadOutcome {
	uploadId: string;
	url: string;
	put: Response;
	finalize: Response;
}

/** REST upload flow: POST /uploads → PUT /b/ul/<token> → POST /uploads/:id/finalize. */
export async function publishViaRest(token: string, bundle: Uint8Array, finalizeBody: Record<string, unknown> = {}): Promise<UploadOutcome> {
	const created = await postJson("/api/v1/uploads", token, {});
	expect(created.status, await created.clone().text()).toBe(201);
	const { upload_id, url } = await jsonOf<{ upload_id: string; url: string }>(created);
	const put = await putBundle(url, bundle);
	const finalize = await postJson(`/api/v1/uploads/${upload_id}/finalize`, token, finalizeBody);
	return { uploadId: upload_id, url, put, finalize };
}

export function putBundle(url: string, bundle: Uint8Array): Promise<Response> {
	return workerFetch(url, { method: "PUT", headers: { "Content-Type": "application/gzip" }, body: bundle });
}

/** Publishes `files` inline through MCP `publish_skill` and returns the structured result. */
export async function publishViaMcp(token: string, files: BundleInputFile[], args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
	const session = await McpTestSession.connect(token);
	return callToolJson(session, "publish_skill", { files: inlineFiles(files), ...args });
}

/** Calls a tool; returns structuredContent, or the parsed error body for isError results. */
export async function callToolJson(session: McpTestSession, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
	const response = await session.callTool(name, args);
	expect(response.error, JSON.stringify(response.error)).toBeUndefined();
	const result = response.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
	if (result.isError) return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
	return result.structuredContent ?? { text: result.content[0]!.text };
}

/** Raw text content of a tool result. */
export async function callToolText(session: McpTestSession, name: string, args: Record<string, unknown> = {}): Promise<string> {
	const response = await session.callTool(name, args);
	const result = response.result as { content: { text: string }[] };
	return result.content.map((part) => part.text).join("\n");
}

/** Sets a skill's visibility directly (sharing itself is tested elsewhere). */
export async function setVisibility(id: string, visibility: "private" | "people" | "company"): Promise<void> {
	const [ns, name] = id.replace(/^@/, "").split("/");
	await run(env.DB, "UPDATE skills SET visibility = ? WHERE namespace_handle = ? AND name = ?", visibility, ns!, name!);
}

export async function grant(id: string, email: string, grantedBy: AppContext): Promise<void> {
	const [ns, name] = id.replace(/^@/, "").split("/");
	await run(
		env.DB,
		"INSERT INTO grants (skill_id, email, granted_by, created_at) SELECT id, ?, ?, ? FROM skills WHERE namespace_handle = ? AND name = ?",
		email,
		grantedBy.user.id,
		new Date().toISOString(),
		ns!,
		name!,
	);
}
