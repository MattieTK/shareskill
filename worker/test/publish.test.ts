import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAppContext } from "../src/context.ts";
import { all, first, run, type SkillRow, type SkillVersionRow } from "../src/db.ts";
import { nowSeconds, signBundleToken } from "../src/services/bundles.ts";
import { decideConfirmation, loadConfirmationById } from "../src/services/confirmations.ts";
import { publishInline } from "../src/services/publish.ts";
import { McpTestSession, v2Client, workerFetch, type ElicitAnswer } from "./helpers.ts";
import {
	FAKE_GITHUB_TOKEN,
	callToolJson,
	inlineFiles,
	jsonOf,
	packFiles,
	postJson,
	publishViaMcp,
	publishViaRest,
	putBundle,
	rawTarGz,
	setVisibility,
	signInUser,
	skillFiles,
	tarGzWithSymlink,
} from "./helpers-skills.ts";

async function skillRow(id: string): Promise<SkillRow | null> {
	const [ns, name] = id.replace(/^@/, "").split("/");
	return first<SkillRow>(env.DB, "SELECT * FROM skills WHERE namespace_handle = ? AND name = ?", ns!, name!);
}

async function versionRows(skillId: string): Promise<SkillVersionRow[]> {
	return all<SkillVersionRow>(env.DB, "SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version", skillId);
}

describe("publish (inline, MCP)", () => {
	it("creates a private skill at @handle/name, stores the bundle in R2 and audits it", async () => {
		const alice = await signInUser("pub-alice@example.com");
		const result = await publishViaMcp(alice.token, skillFiles("pdf-tools"), { changelog: "First cut" });
		expect(result).toMatchObject({
			skill: { id: "@pub-alice/pdf-tools", visibility: "private", access: "owner", latest_version: 1, install_count: 0 },
			version: { version: 1, file_count: 2, changelog: "First cut", published_by: { handle: "pub-alice" } },
		});

		const skill = (await skillRow("@pub-alice/pdf-tools"))!;
		expect(skill.owner_id).toBe(alice.ctx.user.id);
		const [version] = await versionRows(skill.id);
		expect(version!.r2_key).toBe(`bundles/${skill.id}/1/${version!.sha256}.tar.gz`);
		const object = await env.BUNDLES.get(version!.r2_key);
		expect(object).not.toBeNull();
		const audit = await all<{ action: string; detail_json: string }>(env.DB, "SELECT action, detail_json FROM audit_log WHERE skill_id = ?", skill.id);
		expect(audit.map((row) => row.action)).toEqual(["skill.published"]);
		expect(JSON.parse(audit[0]!.detail_json)).toMatchObject({ id: "@pub-alice/pdf-tools", version: 1, source: "inline" });
	});

	it("publishing the same name again is a new version", async () => {
		const alice = await signInUser("pub-again@example.com");
		await publishViaMcp(alice.token, skillFiles("notes"));
		const second = await publishViaMcp(alice.token, skillFiles("notes", { description: "Second take on notes, now with more detail." }));
		expect(second).toMatchObject({ skill: { id: "@pub-again/notes", latest_version: 2, description: "Second take on notes, now with more detail." }, version: { version: 2 } });
		const skill = (await skillRow("@pub-again/notes"))!;
		expect((await versionRows(skill.id)).map((row) => row.version)).toEqual([1, 2]);
		const audit = await all<{ action: string }>(env.DB, "SELECT action FROM audit_log WHERE skill_id = ? ORDER BY at", skill.id);
		expect(audit.map((row) => row.action)).toEqual(["skill.published", "skill.version_published"]);
	});

	it("never applies company visibility at publish time", async () => {
		const alice = await signInUser("pub-vis@example.com");
		const result = await publishViaMcp(alice.token, skillFiles("wide"), { visibility: "company" });
		expect(result).toMatchObject({ skill: { visibility: "private" } });
		expect(result.message).toMatch(/share_skill/);
		const people = await publishViaMcp(alice.token, skillFiles("narrow"), { visibility: "people" });
		expect(people).toMatchObject({ skill: { visibility: "people" } });
	});

	it("rejects invalid frontmatter with validation_failed details", async () => {
		const alice = await signInUser("pub-invalid@example.com");
		const files = skillFiles("ok-name");
		files[0]!.data = new TextEncoder().encode("---\nname: Bad_Name\n---\nbody\n");
		const result = await publishViaMcp(alice.token, files);
		expect(result).toMatchObject({ error: { code: "validation_failed" } });
		const details = (result.error as { details: { errors: { code: string }[] } }).details;
		expect(details.errors.map((issue) => issue.code)).toEqual(expect.arrayContaining(["name_charset", "description_missing"]));
	});

	it("rejects inline files over 256 KiB and points at begin_upload", async () => {
		const alice = await signInUser("pub-big@example.com");
		const result = await publishViaMcp(alice.token, skillFiles("big", { extra: { "references/a.md": "a".repeat(200_000), "references/b.md": "b".repeat(100_000) } }));
		expect(result).toMatchObject({ error: { code: "payload_too_large" } });
		expect(JSON.stringify(result)).toContain("begin_upload");
	});

	it("rejects path traversal in inline file paths", async () => {
		const alice = await signInUser("pub-traversal-inline@example.com");
		const result = await publishViaMcp(alice.token, [...skillFiles("trav"), { path: "../escape.md", data: new TextEncoder().encode("x") }]);
		expect(result).toMatchObject({ error: { code: "validation_failed" } });
		expect(JSON.stringify(result)).toContain("bundle_path_traversal");
		expect(await skillRow("@pub-traversal-inline/trav")).toBeNull();
	});
});

describe("ownership and the name rule", () => {
	it("non-owners get forbidden when publishing a new version of someone else's skill", async () => {
		const alice = await signInUser("own-alice@example.com");
		const bob = await signInUser("own-bob@example.com");
		await publishViaMcp(alice.token, skillFiles("team-guide"));
		await setVisibility("@own-alice/team-guide", "company");

		const byId = await publishViaMcp(bob.token, skillFiles("team-guide"), { id: "@own-alice/team-guide" });
		expect(byId).toMatchObject({ error: { code: "forbidden" } });

		// Via REST upload too.
		const upload = await publishViaRest(bob.token, await packFiles(skillFiles("team-guide")), { id: "@own-alice/team-guide" });
		expect(upload.finalize.status).toBe(403);

		// Without an id the name lands in Bob's own namespace instead.
		const own = await publishViaMcp(bob.token, skillFiles("team-guide"));
		expect(own).toMatchObject({ skill: { id: "@own-bob/team-guide" } });
		expect((await skillRow("@own-alice/team-guide"))!.latest_version).toBe(1);
	});

	it("an id in your namespace that was transferred away is forbidden; the new owner keeps publishing to it", async () => {
		const alice = await signInUser("xfer-alice@example.com");
		const bob = await signInUser("xfer-bob@example.com");
		await publishViaMcp(alice.token, skillFiles("moved"));
		await run(env.DB, "UPDATE skills SET owner_id = ? WHERE namespace_handle = 'xfer-alice' AND name = 'moved'", bob.ctx.user.id);

		expect(await publishViaMcp(alice.token, skillFiles("moved"))).toMatchObject({ error: { code: "forbidden" } });
		expect(await publishViaMcp(bob.token, skillFiles("moved"))).toMatchObject({ skill: { id: "@xfer-alice/moved", latest_version: 2 } });
	});

	it("rejects publishing to an id whose name differs from SKILL.md", async () => {
		const alice = await signInUser("pub-mismatch@example.com");
		await publishViaMcp(alice.token, skillFiles("one"));
		const result = await publishViaMcp(alice.token, skillFiles("two"), { id: "@pub-mismatch/one" });
		expect(result).toMatchObject({ error: { code: "validation_failed" } });
	});

	it("revives a soft-deleted skill as private with versions continuing and old grants dropped", async () => {
		const alice = await signInUser("revive@example.com");
		await publishViaMcp(alice.token, skillFiles("phoenix"));
		await setVisibility("@revive/phoenix", "people");
		const skill = (await skillRow("@revive/phoenix"))!;
		await run(env.DB, "INSERT INTO grants (skill_id, email, granted_by, created_at) VALUES (?, 'friend@example.com', ?, ?)", skill.id, alice.ctx.user.id, new Date().toISOString());
		await run(env.DB, "UPDATE skills SET deleted_at = ? WHERE id = ?", new Date().toISOString(), skill.id);

		const result = await publishViaMcp(alice.token, skillFiles("phoenix"));
		expect(result).toMatchObject({ skill: { id: "@revive/phoenix", visibility: "private", latest_version: 2 } });
		expect(await all(env.DB, "SELECT * FROM grants WHERE skill_id = ?", skill.id)).toEqual([]);
	});

	it("after a real delete, re-publishing @ns/name revives it privately: grants dropped, others can't see it, deleted versions gone", async () => {
		const alice = await signInUser("reuse-alice@example.com");
		const bob = await signInUser("reuse-bob@example.com");
		const id = "@reuse-alice/reborn";
		await publishViaMcp(alice.token, skillFiles("reborn"));
		await publishViaMcp(alice.token, skillFiles("reborn", { body: "# v2\n" }));
		expect(await postJson("/api/v1/skills/reuse-alice/reborn/share", alice.token, { emails: [bob.email], visibility: "people" })).toHaveProperty("status", 200);
		const skill = (await skillRow(id))!;

		// The real delete flow (confirmation, R2 cleanup), not a direct UPDATE.
		const gate = (await jsonOf<{ confirmation_required: { confirmation_id: string } }>(
			await workerFetch("/api/v1/skills/reuse-alice/reborn", { method: "DELETE", headers: { Authorization: `Bearer ${alice.token}` } }),
		)).confirmation_required;
		await decideConfirmation(alice.ctx, (await loadConfirmationById(alice.ctx, gate.confirmation_id))!, "confirm");
		const deleted = await workerFetch("/api/v1/skills/reuse-alice/reborn", {
			method: "DELETE",
			headers: { Authorization: `Bearer ${alice.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ confirmation_id: gate.confirmation_id }),
		});
		expect(deleted.status).toBe(200);

		// Someone else can't claim the name in alice's namespace; alice's own publish revives it.
		const revived = await publishViaMcp(alice.token, skillFiles("reborn", { body: "# reborn\n" }));
		expect(revived).toMatchObject({ skill: { id, visibility: "private", latest_version: 3 }, version: { version: 3 } });
		expect((await skillRow(id))!.id).toBe(skill.id);
		expect(await all(env.DB, "SELECT * FROM grants WHERE skill_id = ?", skill.id)).toEqual([]);
		expect((await postJson("/api/v1/skills/reuse-alice/reborn/download", bob.token, {})).status).toBe(404);

		// Versions whose bundles the delete removed are no longer listed or fetchable.
		const detail = await jsonOf<{ versions: { version: number }[] }>(await workerFetch(`/api/v1/skills/reuse-alice/reborn`, { headers: { Authorization: `Bearer ${alice.token}` } }));
		expect(detail.versions.map((v) => v.version)).toEqual([3]);
		const old = await workerFetch(`/api/v1/skills/reuse-alice/reborn?version=1`, { headers: { Authorization: `Bearer ${alice.token}` } });
		expect(old.status).toBe(404);
		expect((await postJson("/api/v1/skills/reuse-alice/reborn/download", alice.token, { version: 2 })).status).toBe(404);
	});
});

describe("upload slots", () => {
	it("publishes through POST /uploads → PUT /b/ul → finalize", async () => {
		const alice = await signInUser("up-alice@example.com");
		const { put, finalize, url } = await publishViaRest(alice.token, await packFiles(skillFiles("uploaded")), { changelog: "via upload" });
		expect(url).toMatch(/^http:\/\/localhost\/b\/ul\//);
		expect(put.status).toBe(201);
		expect(finalize.status).toBe(201);
		expect(await finalize.json()).toMatchObject({ skill: { id: "@up-alice/uploaded", latest_version: 1 }, version: { changelog: "via upload" } });
	});

	it("inline and upload-slot publishes store identical results for the same files", async () => {
		const alice = await signInUser("twin@example.com");
		const files = skillFiles("twin", { executables: ["references/guide.md"], extra: { "scripts/run.sh": "#!/bin/sh\necho hi\n" } });
		await publishViaMcp(alice.token, files);
		const upload = await publishViaRest(alice.token, await packFiles(files));
		expect(upload.finalize.status).toBe(201);

		const skill = (await skillRow("@twin/twin"))!;
		const [inline, uploaded] = await versionRows(skill.id);
		for (const field of ["sha256", "size_bytes", "file_count", "manifest_json", "frontmatter_json", "published_by"] as const) {
			expect(uploaded![field], field).toEqual(inline![field]);
		}
		const [a, b] = await Promise.all([env.BUNDLES.get(inline!.r2_key), env.BUNDLES.get(uploaded!.r2_key)]);
		expect(new Uint8Array(await b!.arrayBuffer())).toEqual(new Uint8Array(await a!.arrayBuffer()));
	});

	it("upload tokens are single-use", async () => {
		const alice = await signInUser("up-once@example.com");
		const bundle = await packFiles(skillFiles("once"));
		const created = await jsonOf<{ upload_id: string; url: string }>(await postJson("/api/v1/uploads", alice.token, {}));
		expect((await putBundle(created.url, bundle)).status).toBe(201);
		const replay = await putBundle(created.url, await packFiles(skillFiles("once", { description: "A replaced bundle that should never land." })));
		expect(replay.status).toBe(409);

		// After finalize the slot is gone, so the URL can't be reused either.
		expect((await postJson(`/api/v1/uploads/${created.upload_id}/finalize`, alice.token, {})).status).toBe(201);
		expect((await putBundle(created.url, bundle)).status).toBe(403);
		expect((await postJson(`/api/v1/uploads/${created.upload_id}/finalize`, alice.token, {})).status).toBe(404);
	});

	it("upload tokens and slots are bound to the user, expire, and can't be tampered with or used as download tokens", async () => {
		const alice = await signInUser("up-bound@example.com");
		const bob = await signInUser("up-bound-bob@example.com");
		const created = await jsonOf<{ upload_id: string; url: string }>(await postJson("/api/v1/uploads", alice.token, {}));
		const token = created.url.split("/b/ul/")[1]!;

		// Bob can't finalize Alice's slot.
		expect((await putBundle(created.url, await packFiles(skillFiles("bound")))).status).toBe(201);
		expect((await postJson(`/api/v1/uploads/${created.upload_id}/finalize`, bob.token, {})).status).toBe(404);

		// A token claiming Alice's slot for Bob fails (slot user mismatch), and a re-signed claim edit fails the HMAC.
		const forBob = await signBundleToken(env, { p: "ul", u: bob.ctx.user.id, id: created.upload_id, exp: nowSeconds() + 60 });
		expect((await putBundle(`http://localhost/b/ul/${forBob}`, new Uint8Array([1]))).status).toBe(403);
		const [payload, signature] = token.split(".");
		const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
		const edited = btoa(JSON.stringify({ ...claims, u: bob.ctx.user.id })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		expect((await putBundle(`http://localhost/b/ul/${edited}.${signature}`, new Uint8Array([1]))).status).toBe(403);

		// Expired.
		const fresh = await jsonOf<{ upload_id: string }>(await postJson("/api/v1/uploads", alice.token, {}));
		const expired = await signBundleToken(env, { p: "ul", u: alice.ctx.user.id, id: fresh.upload_id, exp: nowSeconds() - 1 });
		expect((await putBundle(`http://localhost/b/ul/${expired}`, await packFiles(skillFiles("late")))).status).toBe(410);

		// An upload token is not a download token.
		expect((await workerFetch(`/b/dl/${token}`)).status).toBe(403);
	});

	it("rejects path traversal and symlinks in uploaded tarballs end to end", async () => {
		const alice = await signInUser("up-evil@example.com");
		const skillMd = "---\nname: evil\ndescription: Looks harmless but carries a nasty payload.\n---\nbody\n";

		const traversal = await publishViaRest(alice.token, await rawTarGz([{ path: "SKILL.md", text: skillMd }, { path: "../../etc/evil.md", text: "x" }]));
		expect(traversal.finalize.status).toBe(422);
		const traversalBody = await jsonOf<{ error: { code: string; details: { errors: { code: string }[] } } }>(traversal.finalize);
		expect(traversalBody.error.code).toBe("validation_failed");
		expect(traversalBody.error.details.errors.map((issue) => issue.code)).toContain("bundle_path_traversal");

		const absolute = await publishViaRest(alice.token, await rawTarGz([{ path: "SKILL.md", text: skillMd }, { path: "/etc/evil.md", text: "x" }]));
		expect(absolute.finalize.status).toBe(422);

		const symlink = await publishViaRest(alice.token, await tarGzWithSymlink([{ path: "SKILL.md", text: skillMd }], "references/passwd.md", "/etc/passwd"));
		expect(symlink.finalize.status).toBe(422);
		const symlinkBody = await jsonOf<{ error: { details: { errors: { code: string }[] } } }>(symlink.finalize);
		expect(symlinkBody.error.details.errors.map((issue) => issue.code)).toContain("bundle_symlink");

		expect(await skillRow("@up-evil/evil")).toBeNull();
		// The failed slot was released.
		expect((await postJson(`/api/v1/uploads/${symlink.uploadId}/finalize`, alice.token, {})).status).toBe(404);
	});

	it("refuses bodies over the 5 MiB limit", async () => {
		const alice = await signInUser("up-huge@example.com");
		const created = await jsonOf<{ url: string }>(await postJson("/api/v1/uploads", alice.token, {}));
		const response = await putBundle(created.url, new Uint8Array(5 * 1024 * 1024 + 1));
		expect(response.status).toBe(413);
	});
});

describe("secret findings", () => {
	const secretBody = `# Deploy\n\nUse token ${FAKE_GITHUB_TOKEN} to push.\n`;

	it("block the publish, return findings without the secret, and create nothing", async () => {
		const alice = await signInUser("sec-block@example.com");
		const session = await McpTestSession.connect(alice.token);
		const response = await session.callTool("publish_skill", { files: inlineFiles(skillFiles("leaky", { body: secretBody })) });
		const raw = JSON.stringify(response);
		expect(raw).not.toContain(FAKE_GITHUB_TOKEN);
		expect(raw).not.toContain(FAKE_GITHUB_TOKEN.slice(8));
		const result = (response.result as { structuredContent: { findings: { id: string; rule: string; preview: string }[]; message: string } }).structuredContent;
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]).toMatchObject({ rule: "github-token", path: "SKILL.md" });
		expect(result.message).toMatch(/acknowledge_findings/);
		expect(await skillRow("@sec-block/leaky")).toBeNull();

		// Acknowledging only some findings is not enough.
		const partial = await callToolJson(session, "publish_skill", { files: inlineFiles(skillFiles("leaky", { body: secretBody })), acknowledge_findings: ["nope"] });
		expect(partial).toHaveProperty("findings");
		expect(await skillRow("@sec-block/leaky")).toBeNull();
	});

	it("apply EXTRA_SECRET_PATTERNS", async () => {
		const alice = await signInUser("sec-extra@example.com");
		const ctx = createAppContext({ ...env, EXTRA_SECRET_PATTERNS: JSON.stringify([{ id: "acme", regex: "acme_tok_[a-z0-9]{12}", description: "ACME token" }]) } as Env, alice.ctx.user);
		const result = await publishInline(ctx, { files: inlineFiles(skillFiles("acme", { body: "Use acme_tok_q8w7e6r5t4y3 here.\n" })) });
		expect(result).toMatchObject({ findings: [{ rule: "custom:acme" }] });
		expect(JSON.stringify(result)).not.toContain("acme_tok_q8w7e6r5t4y3");
	});

	it("can be acknowledged through the confirmation URL flow (REST)", async () => {
		const alice = await signInUser("sec-ack@example.com");
		const bundle = await packFiles(skillFiles("acked", { body: secretBody }));
		const first = await publishViaRest(alice.token, bundle);
		expect(first.finalize.status).toBe(200);
		const { findings } = await jsonOf<{ findings: { id: string }[] }>(first.finalize);
		const ids = findings.map((finding) => finding.id);

		const pending = await postJson(`/api/v1/uploads/${first.uploadId}/finalize`, alice.token, { acknowledge_findings: ids });
		expect(pending.status).toBe(202);
		const { confirmation_required } = await jsonOf<{ confirmation_required: { confirmation_id: string; url: string; message: string } }>(pending);
		expect(confirmation_required.message).toContain("@sec-ack/acked");
		expect(confirmation_required.message).not.toContain(FAKE_GITHUB_TOKEN);

		// Not confirmed yet.
		const early = await postJson(`/api/v1/uploads/${first.uploadId}/finalize`, alice.token, { acknowledge_findings: ids, confirmation_id: confirmation_required.confirmation_id });
		expect(early.status).toBe(409);

		const loaded = await loadConfirmationById(alice.ctx, confirmation_required.confirmation_id);
		expect(await decideConfirmation(alice.ctx, loaded!, "confirm")).toBe("confirmed");
		const done = await postJson(`/api/v1/uploads/${first.uploadId}/finalize`, alice.token, { acknowledge_findings: ids, confirmation_id: confirmation_required.confirmation_id });
		expect(done.status).toBe(201);

		const skill = (await skillRow("@sec-ack/acked"))!;
		const audit = await all<{ action: string; detail_json: string }>(env.DB, "SELECT action, detail_json FROM audit_log WHERE skill_id = ? ORDER BY at", skill.id);
		expect(audit.map((row) => row.action)).toEqual(["skill.published", "skill.secret_findings_acknowledged"]);
		expect(audit.map((row) => row.detail_json).join("")).not.toContain(FAKE_GITHUB_TOKEN);
	});

	it("can be acknowledged with MCP elicitation (2026-07-28 client), and only after the user accepts", async () => {
		const alice = await signInUser("sec-elicit@example.com");
		const files = inlineFiles(skillFiles("elicited", { body: secretBody }));
		let answer: ElicitAnswer = { action: "decline" };
		const mcp = await v2Client(alice.token, { answer: () => answer });
		const call = async (args: Record<string, unknown>) => (await mcp.client.callTool({ name: "publish_skill", arguments: args })).structuredContent as Record<string, unknown>;
		const blocked = await call({ files });
		const ids = (blocked.findings as { id: string }[]).map((finding) => finding.id);
		expect(mcp.elicitations).toEqual([]);

		// Declined: nothing is published.
		expect(await call({ files, acknowledge_findings: ids })).toMatchObject({ findings: expect.any(Array), message: expect.stringContaining("cancelled") });
		expect(await skillRow("@sec-elicit/elicited")).toBeNull();

		answer = { action: "accept", content: {} };
		const result = await call({ files, acknowledge_findings: ids });
		expect(mcp.elicitations).toHaveLength(2);
		expect(mcp.elicitations.join("")).not.toContain(FAKE_GITHUB_TOKEN);
		expect(mcp.elicitations[1]).toContain("@sec-elicit/elicited");
		expect(result).toMatchObject({ skill: { id: "@sec-elicit/elicited", latest_version: 1 } });
	});

	it("a legacy client that declares elicitation gets the confirmation URL, never a silent publish", async () => {
		const alice = await signInUser("sec-legacy@example.com");
		const files = inlineFiles(skillFiles("legacy-acked", { body: secretBody }));
		const session = await McpTestSession.connect(alice.token, { elicitation: { form: {} } });
		const blocked = await callToolJson(session, "publish_skill", { files });
		const ids = (blocked.findings as { id: string }[]).map((finding) => finding.id);
		const gated = await callToolJson(session, "publish_skill", { files, acknowledge_findings: ids });
		expect(gated).toMatchObject({ confirmation_required: { confirmation_id: expect.any(String), url: expect.stringContaining("/confirm/") } });
		expect(await skillRow("@sec-legacy/legacy-acked")).toBeNull();
	});

	it("suppressed findings publish and are audited", async () => {
		const alice = await signInUser("sec-allow@example.com");
		const result = await publishViaMcp(alice.token, skillFiles("allowed", { body: `token ${FAKE_GITHUB_TOKEN} <!-- shareskill:allow-secret -->\n` }));
		expect(result).toMatchObject({ skill: { id: "@sec-allow/allowed" } });
		const skill = (await skillRow("@sec-allow/allowed"))!;
		const audit = await all<{ action: string; detail_json: string }>(env.DB, "SELECT action, detail_json FROM audit_log WHERE skill_id = ?", skill.id);
		expect(audit.map((row) => row.action)).toContain("skill.secret_suppressed");
		expect(audit.map((row) => row.detail_json).join("")).not.toContain(FAKE_GITHUB_TOKEN);
	});
});
