import { SkillsClient, SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";
import { sha256Hex } from "@shareskill/core";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createAppContext } from "../src/context.ts";
import { all, first, nowIso, run } from "../src/db.ts";
import { shareskillSkillSource } from "../src/mcp/skills.ts";
import { getAdminStats } from "../src/services/admin.ts";
import { listedSkillsPage, listPrefsFor, mcpUserCounts, setSkillListed } from "../src/services/skill-list.ts";
import { apiFetch, McpTestSession, signIn, v2Client, type V2Client } from "./helpers.ts";
import { callToolJson, grant, jsonOf, publishViaMcp, setVisibility, signInUser, skillFiles, TINY_PNG, type TestUser } from "./helpers-skills.ts";

/**
 * The MCP Skills extension (docs/SPEC.md §13.2): skills/list, skills/get and
 * resources/read of skill:// URIs, the MCP skill list, usage counting, and the
 * security invariants (authorization before cache/R2, no leaks).
 */

const HOST = "localhost"; // PUBLIC_URL in tests is http://localhost
const uri = (id: string, path = "SKILL.md") => `skill://${HOST}/${id.replace(/^@/, "")}/${path}`;

async function skillsFor(user: TestUser): Promise<{ mcp: V2Client; skills: SkillsClient }> {
	const mcp = await v2Client(user.token);
	return { mcp, skills: new SkillsClient(mcp.client) };
}

const BUILTIN_URI = `skill://${HOST}/_builtin/shareskill/SKILL.md`;
const isBuiltin = (entry: { _meta?: Record<string, unknown> }) => entry._meta?.["io.shareskill/builtin"] === true;

/** The user's listed skills, without the built-in shareskill skill (which every list has; asserted separately). */
async function listedIds(user: TestUser): Promise<string[]> {
	const { skills } = await skillsFor(user);
	const { skills: entries } = await skills.list();
	expect(entries.filter(isBuiltin).map((entry) => entry.uri)).toEqual([BUILTIN_URI]);
	return entries.filter((entry) => !isBuiltin(entry)).map((entry) => entry._meta?.["io.shareskill/id"] as string).sort();
}

async function uuidOf(id: string): Promise<string> {
	const [ns, name] = id.replace(/^@/, "").split("/");
	return (await first<{ id: string }>(env.DB, "SELECT id FROM skills WHERE namespace_handle = ? AND name = ?", ns!, name!))!.id;
}

/** The error a 2026-07-28 client gets for skills/get and resources/read of `target`, with the URI blanked out. */
async function notServedErrors(mcp: V2Client, target: string): Promise<{ get: unknown; read: unknown }> {
	const skills = new SkillsClient(mcp.client);
	const describe = (error: unknown) => {
		const e = error as { code?: number; message?: string };
		return { code: e.code, message: String(e.message).replaceAll(target, "<uri>") };
	};
	const get = await skills.get(target).then(
		() => "served",
		(error: unknown) => describe(error),
	);
	const read = await mcp.client.readResource({ uri: target }).then(
		() => "served",
		(error: unknown) => describe(error),
	);
	return { get, read };
}

describe("skills extension: end to end with the v2 client", () => {
	it("skills/list → skills/get → resources/read of SKILL.md for a shared skill, digests verified", async () => {
		const owner = await signInUser("ext-owner@example.com");
		const friend = await signInUser("ext-friend@example.com");
		const files = skillFiles("deploy-checklist", { binary: { "assets/logo.png": TINY_PNG }, extra: { "references/space name.md": "spaces\n" } });
		await publishViaMcp(owner.token, files);
		const id = "@ext-owner/deploy-checklist";
		await setVisibility(id, "people");
		await grant(id, friend.email, owner.ctx);

		const { mcp, skills } = await skillsFor(friend);
		expect(skills.supported).toBe(true);
		const listing = await skills.list();
		expect(listing).toMatchObject({ ttlMs: 60_000, cacheScope: "private", invalid: [] });
		expect(listing.skills.map((skill) => skill.uri)).toEqual([BUILTIN_URI, uri(id)]);
		const entry = listing.skills[1]!;
		expect(entry.uri).toBe(uri(id));
		expect(entry.frontmatter).toEqual({ name: "deploy-checklist", description: "Helps with deploy-checklist tasks in a predictable way." });
		expect(entry._meta).toEqual({
			"io.shareskill/id": id,
			"io.shareskill/version": 1,
			"io.shareskill/latest_version": 1,
			"io.shareskill/auto_update": false,
			"io.shareskill/update_available": false,
			"io.shareskill/author_handle": "ext-owner",
			"io.shareskill/access": "shared_with_you",
			"io.shareskill/updated_at": expect.any(String),
		});
		const resources = entry.resources as { uri: string; digest: string; size: number }[];
		expect(resources.map((resource) => resource.uri).sort()).toEqual(
			[uri(id), uri(id, "assets/logo.png"), uri(id, "references/guide.md"), uri(id, "references/space%20name.md")].sort(),
		);
		for (const file of files) {
			const resource = resources.find((r) => decodeURIComponent(r.uri) === uri(id, file.path))!;
			expect(resource).toEqual({ uri: expect.any(String), digest: `sha256:${await sha256Hex(file.data)}`, size: file.data.byteLength });
		}

		const got = await skills.get(entry.uri);
		expect(got.skill).toEqual(entry);
		expect(got).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });

		// SkillsClient.read checks the listing, size, digest and (for SKILL.md) the frontmatter.
		const skillMd = await skills.read(got.skill);
		expect(skillMd).toMatchObject({ verified: true, frontmatter: entry.frontmatter });
		expect(skillMd.text).toBe(new TextDecoder().decode(files.find((file) => file.path === "SKILL.md")!.data));
		const guide = await skills.read(got.skill, "references/guide.md");
		expect(guide.text).toContain("Guide for deploy-checklist");
		const spaced = await skills.read(got.skill, "references/space name.md");
		expect(spaced.text).toBe("spaces\n");
		const logo = await skills.read(got.skill, "assets/logo.png");
		expect([...logo.bytes]).toEqual([...TINY_PNG]);
		expect(logo).toMatchObject({ verified: true, mimeType: "image/png" });

		// The owner lists it too (own skills are listed by default), as access "owner".
		const own = await skillsFor(owner);
		expect((await own.skills.list()).skills.filter((s) => !isBuiltin(s)).map((s) => s._meta?.["io.shareskill/access"])).toEqual(["owner"]);
		await mcp.close();
	});

	it("legacy-era clients get the same skills methods (no cache hints)", async () => {
		const owner = await signInUser("ext-legacy@example.com");
		await publishViaMcp(owner.token, skillFiles("legacy-listed"));
		const session = await McpTestSession.connect(owner.token);
		expect(session.initializeResult).toMatchObject({ capabilities: { extensions: { "io.modelcontextprotocol/skills": {} } } });
		const listing = await session.request("skills/list");
		expect(listing.result).toMatchObject({ skills: [{ uri: BUILTIN_URI }, { uri: uri("@ext-legacy/legacy-listed") }] });
		expect(listing.result).not.toHaveProperty("ttlMs");
		const read = await session.request("resources/read", { uri: uri("@ext-legacy/legacy-listed") });
		expect(read.result).toMatchObject({ contents: [{ uri: uri("@ext-legacy/legacy-listed"), text: expect.stringContaining("name: legacy-listed") }] });
	});

	it("serves only the latest version", async () => {
		const owner = await signInUser("ext-versions@example.com");
		await publishViaMcp(owner.token, skillFiles("evolves", { description: "First version of it." }));
		await publishViaMcp(owner.token, skillFiles("evolves", { description: "Second version of it." }));
		const { skills } = await skillsFor(owner);
		const { skill } = await skills.get(uri("@ext-versions/evolves"));
		expect(skill._meta?.["io.shareskill/version"]).toBe(2);
		expect((await skills.read(skill)).text).toContain("Second version of it.");
	});
});

describe("the MCP skill list", () => {
	it("defaults: own skills and people-shares; company skills of others only once added; hide and re-add", async () => {
		const alice = await signInUser("list-alice@example.com");
		const bob = await signInUser("list-bob@example.com");
		await publishViaMcp(alice.token, skillFiles("alice-people"));
		await publishViaMcp(alice.token, skillFiles("alice-company"));
		await publishViaMcp(alice.token, skillFiles("alice-private"));
		await publishViaMcp(bob.token, skillFiles("bob-own"));
		await setVisibility("@list-alice/alice-people", "people");
		await grant("@list-alice/alice-people", bob.email, alice.ctx);
		await setVisibility("@list-alice/alice-company", "company");
		// A company skill that also has a grant for bob is still not a default (only `people` grants are).
		await grant("@list-alice/alice-company", bob.email, alice.ctx);

		expect(await listedIds(bob)).toEqual(["@list-alice/alice-people", "@list-bob/bob-own"]);

		const bobMcp = await McpTestSession.connect(bob.token);
		const added = await callToolJson(bobMcp, "set_skill_listed", { id: "@list-alice/alice-company", listed: true });
		expect(added).toEqual({
			id: "@list-alice/alice-company",
			listed: true,
			listed_by_default: false,
			pinned_version: 1,
			auto_update: false,
			latest_version: 1,
			effect: expect.stringContaining("is in your MCP skill list"),
		});
		const hidden = await callToolJson(bobMcp, "set_skill_listed", { id: "@list-bob/bob-own", listed: false });
		expect(hidden).toMatchObject({ listed: false, listed_by_default: true });
		expect(await listedIds(bob)).toEqual(["@list-alice/alice-company", "@list-alice/alice-people"]);

		// search_skills and get_skill report `listed` for the viewer.
		const search = await callToolJson(bobMcp, "search_skills", {});
		const flags = Object.fromEntries((search.skills as { id: string; listed: boolean }[]).map((s) => [s.id, s.listed]));
		expect(flags).toEqual({ "@list-alice/alice-company": true, "@list-alice/alice-people": true, "@list-bob/bob-own": false });
		expect(await callToolJson(bobMcp, "get_skill", { id: "@list-bob/bob-own" })).toMatchObject({ listed: false });

		// REST: PUT /api/v1/skills/:ns/:name/listed, same service.
		const put = await apiFetch("/api/v1/skills/list-bob/bob-own/listed", bob.token, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ listed: true }),
		});
		expect(put.status).toBe(200);
		expect(await jsonOf(put)).toMatchObject({ id: "@list-bob/bob-own", listed: true, listed_by_default: true });
		const rest = await jsonOf<{ skills: { id: string; listed: boolean }[] }>(await apiFetch("/api/v1/skills?scope=mine", bob.token));
		expect(rest.skills).toEqual([expect.objectContaining({ id: "@list-bob/bob-own", listed: true })]);
		const bad = await apiFetch("/api/v1/skills/list-bob/bob-own/listed", bob.token, { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });
		expect(bad.status).toBe(400);
		expect(await listedIds(bob)).toEqual(["@list-alice/alice-company", "@list-alice/alice-people", "@list-bob/bob-own"]);

		// Audited as a preference, not shown on the admin panel.
		const audit = await all<{ action: string; detail_json: string }>(env.DB, "SELECT action, detail_json FROM audit_log WHERE actor_id = ? AND action = 'skill.list_pref_changed'", bob.ctx.user.id);
		expect(audit.map((row) => JSON.parse(row.detail_json))).toEqual([
			{ listed: true, pinned_version: 1, auto_update: false },
			{ listed: false, pinned_version: null, auto_update: false },
			{ listed: true, pinned_version: null, auto_update: false },
		]);
		const admin = await signInUser("admin@example.com");
		const stats = await getAdminStats(admin.ctx);
		expect(stats.recent_activity.map((entry) => entry.action)).not.toContain("skill.list_pref_changed");

		// listPrefsFor (used by the control panel).
		const prefs = await listPrefsFor(bob.ctx, [await uuidOf("@list-alice/alice-company"), await uuidOf("@list-alice/alice-private"), await uuidOf("@list-bob/bob-own")]);
		expect(Object.fromEntries([...prefs].map(([key, value]) => [key, value]))).toEqual({
			[await uuidOf("@list-alice/alice-company")]: { listed: true, listed_by_default: false, pinned_version: 1, auto_update: false },
			[await uuidOf("@list-bob/bob-own")]: { listed: true, listed_by_default: true, pinned_version: null, auto_update: false },
		});
	});

	it("pages through the list by @namespace/name", async () => {
		const user = await signInUser("list-pages@example.com");
		for (const name of ["page-c", "page-a", "page-b"]) await publishViaMcp(user.token, skillFiles(name));
		const first = await listedSkillsPage(user.ctx, { limit: 2 });
		expect(first.items.map((item) => item.name)).toEqual(["page-a", "page-b"]);
		const second = await listedSkillsPage(user.ctx, { limit: 2, after: first.next! });
		expect(second.items.map((item) => item.name)).toEqual(["page-c"]);
		expect(second.next).toBeUndefined();
	});
});

describe("skills extension security", () => {
	it("an invisible, deleted or nonexistent skill is not served, with the same error as a nonexistent one", async () => {
		const owner = await signInUser("sec-ext-owner@example.com");
		const other = await signInUser("sec-ext-other@example.com");
		await publishViaMcp(owner.token, skillFiles("secret-plan"));
		await publishViaMcp(owner.token, skillFiles("gone-plan"));
		const ownerMcp = await McpTestSession.connect(owner.token);
		await run(env.DB, "UPDATE skills SET deleted_at = ? WHERE namespace_handle = ? AND name = ?", nowIso(), "sec-ext-owner", "gone-plan");

		const { mcp } = await skillsFor(other);
		const nonexistent = await notServedErrors(mcp, uri("@sec-ext-owner/no-such-skill"));
		expect(nonexistent.get).toMatchObject({ code: -32602, message: expect.stringContaining("No skill is served at <uri>") });
		expect(nonexistent.read).toMatchObject({ code: expect.any(Number), message: expect.stringContaining("<uri>") });
		expect(await notServedErrors(mcp, uri("@sec-ext-owner/secret-plan"))).toEqual(nonexistent);
		expect(await notServedErrors(mcp, uri("@sec-ext-owner/gone-plan"))).toEqual(nonexistent);
		expect(await notServedErrors(mcp, uri("@sec-ext-owner/secret-plan", "references/guide.md"))).toEqual(
			await notServedErrors(mcp, uri("@sec-ext-owner/no-such-skill", "references/guide.md")),
		);
		// The owner can read it; a deleted skill not even by its owner.
		expect((await mcp.client.readResource({ uri: uri("@sec-ext-owner/secret-plan") }).catch(() => null))).toBeNull();
		expect((await ownerMcp.request("resources/read", { uri: uri("@sec-ext-owner/secret-plan") })).result).toBeTruthy();
		expect((await ownerMcp.request("resources/read", { uri: uri("@sec-ext-owner/gone-plan") })).error).toBeTruthy();
		// Nothing leaks into the list either.
		expect(await listedIds(other)).toEqual([]);
	});

	it("a pref on a skill that becomes invisible has no effect and reveals nothing", async () => {
		const owner = await signInUser("pref-owner@example.com");
		const viewer = await signInUser("pref-viewer@example.com");
		await publishViaMcp(owner.token, skillFiles("was-public"));
		await publishViaMcp(owner.token, skillFiles("was-shared"));
		const publicId = "@pref-owner/was-public";
		const sharedId = "@pref-owner/was-shared";
		await setVisibility(publicId, "company");
		await setVisibility(sharedId, "people");
		await grant(sharedId, viewer.email, owner.ctx);
		await setSkillListed(viewer.ctx, { id: publicId, listed: true });
		await setSkillListed(viewer.ctx, { id: sharedId, listed: true });
		expect(await listedIds(viewer)).toEqual([publicId, sharedId]);
		const uuids = [await uuidOf(publicId), await uuidOf(sharedId)];

		await setVisibility(publicId, "private");
		await run(env.DB, "DELETE FROM grants WHERE email = ?", viewer.email);

		expect(await listedIds(viewer)).toEqual([]);
		expect((await listPrefsFor(viewer.ctx, uuids)).size).toBe(0);
		const { mcp } = await skillsFor(viewer);
		const nonexistent = await notServedErrors(mcp, uri("@pref-owner/never-existed"));
		expect(await notServedErrors(mcp, uri(publicId))).toEqual(nonexistent);
		expect(await notServedErrors(mcp, uri(sharedId))).toEqual(nonexistent);
		const session = await McpTestSession.connect(viewer.token);
		expect(await callToolJson(session, "set_skill_listed", { id: publicId, listed: true })).toMatchObject({ error: { code: "not_found" } });
		const search = (await callToolJson(session, "search_skills", { query: "was" })) as { skills: { id: string }[] };
		expect(search.skills.map((skill) => skill.id)).not.toEqual(expect.arrayContaining([publicId]));
		expect(search.skills.map((skill) => skill.id)).not.toEqual(expect.arrayContaining([sharedId]));
		// The prefs rows are still there; they just don't apply.
		expect(await all(env.DB, "SELECT 1 FROM skill_list_prefs WHERE user_id = ?", viewer.ctx.user.id)).toHaveLength(2);

		// Visible again: the stored choice applies again.
		await setVisibility(publicId, "company");
		expect(await listedIds(viewer)).toEqual([publicId]);
	});

	it("an 'added' pref can never list a skill the viewer can't see", async () => {
		const owner = await signInUser("added-owner@example.com");
		const viewer = await signInUser("added-viewer@example.com");
		await publishViaMcp(owner.token, skillFiles("private-one"));
		await run(
			env.DB,
			"INSERT INTO skill_list_prefs (user_id, skill_id, state, updated_at) VALUES (?, ?, 'added', ?)",
			viewer.ctx.user.id,
			await uuidOf("@added-owner/private-one"),
			nowIso(),
		);
		expect(await listedIds(viewer)).toEqual([]);
		await expect(run(env.DB, "INSERT INTO skill_list_prefs (user_id, skill_id, state, updated_at) VALUES (?, ?, 'pinned', ?)", viewer.ctx.user.id, await uuidOf("@added-owner/private-one"), nowIso())).rejects.toThrow();
	});

	it("authorization runs before any cache lookup or R2 read", async () => {
		const owner = await signInUser("order-owner@example.com");
		const viewer = await signInUser("order-viewer@example.com");
		await publishViaMcp(owner.token, skillFiles("guarded"));
		// Warm the cache with the owner's read, so a cache hit would be possible.
		const ownerSource = shareskillSkillSource(async () => owner.ctx);
		expect(await ownerSource.read(uri("@order-owner/guarded"), {} as never)).toMatchObject({ text: expect.stringContaining("name: guarded") });

		const r2Get = vi.fn();
		const bundles = new Proxy(env.BUNDLES, {
			get(target, prop, receiver) {
				if (prop === "get") return (...args: unknown[]) => (r2Get(...args), target.get(...(args as [string])));
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const cacheMatch = vi.spyOn(caches.default, "match");
		try {
			const viewerCtx = { ...createAppContext({ ...env, BUNDLES: bundles }, viewer.ctx.user) };
			const source = shareskillSkillSource(async () => viewerCtx);
			for (const target of [uri("@order-owner/guarded"), uri("@order-owner/guarded", "references/guide.md")]) {
				expect(await source.read(target, {} as never)).toBeUndefined();
			}
			expect(await source.get(uri("@order-owner/guarded"), {} as never)).toBeUndefined();
			expect(r2Get).not.toHaveBeenCalled();
			expect(cacheMatch).not.toHaveBeenCalled();

			// Once shared, the same path does reach the cache.
			await setVisibility("@order-owner/guarded", "company");
			expect(await source.read(uri("@order-owner/guarded"), {} as never)).toMatchObject({ text: expect.stringContaining("name: guarded") });
			expect(cacheMatch).toHaveBeenCalled();
		} finally {
			cacheMatch.mockRestore();
		}
	});

	it("rejects URI tricks: other hosts, dot segments, encoded slashes", async () => {
		const owner = await signInUser("uri-owner@example.com");
		await publishViaMcp(owner.token, skillFiles("uri-skill"));
		const source = shareskillSkillSource(async () => owner.ctx);
		for (const target of [
			"skill://evil.example/uri-owner/uri-skill/SKILL.md",
			"skill://localhost/uri-owner/uri-skill/../uri-skill/SKILL.md",
			"skill://localhost/uri-owner/uri-skill/%2E%2E/uri-skill/SKILL.md",
			"skill://localhost/uri-owner%2Furi-skill/SKILL.md",
			"skill://localhost/uri-owner/uri-skill/references%2Fguide.md",
			"skill://localhost/uri-owner/uri-skill/",
			"skill://localhost/uri-owner/uri-skill/nope.md",
		]) {
			expect(await source.read(target, {} as never), target).toBeUndefined();
		}
		expect(await source.get("skill://localhost/uri-owner/uri-skill/references/guide.md", {} as never)).toBeUndefined();
	});

	it("never serves a bundle that doesn't match its version (and serves from cache only after verifying)", async () => {
		const owner = await signInUser("tamper-owner@example.com");
		await publishViaMcp(owner.token, skillFiles("tampered"));
		const version = (await first<{ r2_key: string; sha256: string }>(env.DB, "SELECT v.r2_key, v.sha256 FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE s.name = 'tampered'"))!;
		const original = new Uint8Array(await (await env.BUNDLES.get(version.r2_key))!.arrayBuffer());
		// Replace the stored bytes with another valid bundle (different sha256).
		await publishViaMcp(owner.token, skillFiles("other-bundle"));
		const other = (await first<{ r2_key: string }>(env.DB, "SELECT v.r2_key FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE s.name = 'other-bundle'"))!;
		await env.BUNDLES.put(version.r2_key, await (await env.BUNDLES.get(other.r2_key))!.arrayBuffer());
		const source = shareskillSkillSource(async () => owner.ctx);
		await expect(source.read(uri("@tamper-owner/tampered"), {} as never)).rejects.toThrow(/failed verification/);

		// Restore, read once (fills the cache), then remove the bundle: the verified cache entry still serves.
		await env.BUNDLES.put(version.r2_key, original);
		expect(await source.read(uri("@tamper-owner/tampered"), {} as never)).toMatchObject({ text: expect.stringContaining("name: tampered") });
		await env.BUNDLES.delete(version.r2_key);
		expect(await source.read(uri("@tamper-owner/tampered", "references/guide.md"), {} as never)).toMatchObject({ text: expect.stringContaining("Guide") });
	});

	it("skills over the extension's limits (pre-v1.1 bundles) are left out with a log line", async () => {
		const owner = await signInUser("big-owner@example.com");
		await publishViaMcp(owner.token, skillFiles("too-big"));
		await publishViaMcp(owner.token, skillFiles("fits"));
		const manifest = Array.from({ length: 17 }, (_, i) => ({ path: i === 0 ? "SKILL.md" : `part-${i}.md`, sha256: "0".repeat(64), size: 1024 * 1024, executable: false }));
		await run(env.DB, "UPDATE skill_versions SET manifest_json = ? WHERE skill_id = ?", JSON.stringify(manifest), await uuidOf("@big-owner/too-big"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await listedIds(owner)).toEqual(["@big-owner/fits"]);
			const { skills } = await skillsFor(owner);
			await expect(skills.get(uri("@big-owner/too-big"))).rejects.toMatchObject({ code: -32602 });
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("over the MCP Skills extension limits"), expect.objectContaining({ files: 17 }));
		} finally {
			warn.mockRestore();
		}
		// Still available through the tools.
		const session = await McpTestSession.connect(owner.token);
		expect(await callToolJson(session, "search_skills", { scope: "mine" })).toMatchObject({ skills: expect.arrayContaining([expect.objectContaining({ id: "@big-owner/too-big" })]) });
	});

	it("the SkillsClient refuses content that doesn't match the entry", async () => {
		const owner = await signInUser("verify-owner@example.com");
		await publishViaMcp(owner.token, skillFiles("verified"));
		const { skills } = await skillsFor(owner);
		const { skill } = await skills.get(uri("@verify-owner/verified"));
		const forged = { ...skill, resources: (skill.resources as { uri: string; digest: string; size: number }[]).map((r) => ({ ...r, digest: `sha256:${"f".repeat(64)}` })) };
		await expect(skills.read(forged)).rejects.toBeInstanceOf(SkillVerificationError);
	});
});

describe("MCP usage counting", () => {
	it("records the first SKILL.md read per user and version, never the owner's; stats report it", async () => {
		const owner = await signInUser("uses-owner@example.com");
		const reader = await signInUser("uses-reader@example.com");
		const another = await signInUser("uses-another@example.com");
		await publishViaMcp(owner.token, skillFiles("counted"));
		const id = "@uses-owner/counted";
		await setVisibility(id, "company");

		for (const user of [owner, reader, reader, another]) {
			const { skills } = await skillsFor(user);
			const { skill } = await skills.get(uri(id));
			await skills.read(skill);
			await skills.read(skill, "references/guide.md"); // other files don't count
		}
		await publishViaMcp(owner.token, skillFiles("counted", { description: "Second version of counted." }));
		const { skills } = await skillsFor(reader);
		await skills.read((await skills.get(uri(id))).skill);

		const rows = await all<{ user_id: string; version: number }>(env.DB, "SELECT user_id, version FROM skill_uses WHERE skill_id = ? ORDER BY version, user_id", await uuidOf(id));
		expect(rows).toHaveLength(3);
		expect(rows.map((row) => row.user_id)).not.toContain(owner.ctx.user.id);

		const session = await McpTestSession.connect(owner.token);
		expect(await callToolJson(session, "skill_stats", { id })).toMatchObject({
			mcp_users: 2,
			mcp_users_by_version: [
				{ version: 2, users: 1 },
				{ version: 1, users: 2 },
			],
		});
		const rest = await jsonOf(await apiFetch("/api/v1/skills/uses-owner/counted/stats", owner.token));
		expect(rest).toMatchObject({ mcp_users: 2 });

		// mcpUserCounts (control panel): only skills the caller owns.
		const uuid = await uuidOf(id);
		expect([...(await mcpUserCounts(owner.ctx, [uuid]))]).toEqual([[uuid, 2]]);
		expect((await mcpUserCounts(reader.ctx, [uuid])).size).toBe(0);
	});

	it("signed-in user check happens per request", async () => {
		const { accessToken } = await signIn("uses-gone@example.com");
		const mcp = await v2Client(accessToken);
		await run(env.DB, "UPDATE users SET email = 'renamed-gone@example.com', handle = 'renamed-gone' WHERE email = 'uses-gone@example.com'");
		const who = await mcp.client.callTool({ name: "whoami", arguments: {} });
		expect(who.structuredContent).toMatchObject({ email: "renamed-gone@example.com" });
	});
});

describe("MCP skill version pinning and auto-update", () => {
	it("pins colleagues' skills on add, serves the pinned version until approved, and supports opt-in auto-update", async () => {
		const owner = await signInUser("pin-owner@example.com");
		const viewer = await signInUser("pin-viewer@example.com");

		await publishViaMcp(owner.token, skillFiles("pinned-skill", { description: "Version one instructions." }));
		const id = "@pin-owner/pinned-skill";
		await setVisibility(id, "company");

		// Adding a company skill pins it to v1.
		const viewerMcp = await McpTestSession.connect(viewer.token);
		const added = await callToolJson(viewerMcp, "set_skill_listed", { id, listed: true });
		expect(added).toMatchObject({ listed: true, pinned_version: 1, auto_update: false, latest_version: 1 });

		// Owner publishes v2.
		await publishViaMcp(owner.token, skillFiles("pinned-skill", { description: "Version two instructions." }));

		// Owner's own copy tracks latest (v2) automatically.
		const ownList = await (await skillsFor(owner)).skills.list();
		const ownEntry = ownList.skills.find((s) => s.uri === uri(id))!;
		expect(ownEntry._meta).toMatchObject({
			"io.shareskill/version": 2,
			"io.shareskill/latest_version": 2,
			"io.shareskill/update_available": false,
		});

		// Viewer still receives v1 over MCP, with update_available: true.
		const viewerExt = await skillsFor(viewer);
		const viewerList = await viewerExt.skills.list();
		const viewerEntry = viewerList.skills.find((s) => s.uri === uri(id))!;
		expect(viewerEntry.frontmatter.description).toBe("Version one instructions.");
		expect(viewerEntry._meta).toMatchObject({
			"io.shareskill/version": 1,
			"io.shareskill/latest_version": 2,
			"io.shareskill/pinned_version": 1,
			"io.shareskill/auto_update": false,
			"io.shareskill/update_available": true,
		});
		const readV1 = await viewerExt.skills.read(viewerEntry);
		expect(readV1.text).toContain("Version one instructions.");

		// Viewer approves update to v2.
		const upgraded = await callToolJson(viewerMcp, "set_skill_listed", { id, listed: true, version: 2 });
		expect(upgraded).toMatchObject({ listed: true, pinned_version: 2, auto_update: false, latest_version: 2 });
		const afterUpgrade = await viewerExt.skills.get(uri(id));
		expect(afterUpgrade.skill.frontmatter.description).toBe("Version two instructions.");
		expect(afterUpgrade.skill._meta).toMatchObject({
			"io.shareskill/version": 2,
			"io.shareskill/latest_version": 2,
			"io.shareskill/pinned_version": 2,
			"io.shareskill/update_available": false,
		});

		// Viewer opts into auto-update; v3 takes effect immediately.
		const autoOn = await callToolJson(viewerMcp, "set_skill_listed", { id, listed: true, auto_update: true });
		expect(autoOn).toMatchObject({ listed: true, pinned_version: null, auto_update: true, latest_version: 2 });
		await publishViaMcp(owner.token, skillFiles("pinned-skill", { description: "Version three instructions." }));
		const afterV3 = await viewerExt.skills.get(uri(id));
		expect(afterV3.skill.frontmatter.description).toBe("Version three instructions.");
		expect(afterV3.skill._meta).toMatchObject({
			"io.shareskill/version": 3,
			"io.shareskill/latest_version": 3,
			"io.shareskill/auto_update": true,
			"io.shareskill/update_available": false,
		});
	});

	it("lazily pins default-listed people-shared skills on first MCP read", async () => {
		const owner = await signInUser("pin-people-owner@example.com");
		const viewer = await signInUser("pin-people-viewer@example.com");

		await publishViaMcp(owner.token, skillFiles("shared-pin", { description: "Initial shared version." }));
		const id = "@pin-people-owner/shared-pin";
		const ownerMcp = await McpTestSession.connect(owner.token);
		await callToolJson(ownerMcp, "share_skill", { id, emails: [viewer.ctx.user.email] });

		const viewerExt = await skillsFor(viewer);
		const first = await viewerExt.skills.get(uri(id));
		await viewerExt.skills.read(first.skill);

		await publishViaMcp(owner.token, skillFiles("shared-pin", { description: "Unreviewed v2 edit." }));
		const second = await viewerExt.skills.get(uri(id));
		expect(second.skill.frontmatter.description).toBe("Initial shared version.");
		expect(second.skill._meta).toMatchObject({
			"io.shareskill/version": 1,
			"io.shareskill/latest_version": 2,
			"io.shareskill/pinned_version": 1,
			"io.shareskill/update_available": true,
		});
	});
});
