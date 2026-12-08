import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { newId, nowIso, run } from "../src/db.ts";
import { controlPanelResource } from "../src/mcp/resources/control-panel.ts";
import { resources } from "../src/mcp/resources/index.ts";
import type { ToolContext } from "../src/mcp/tool.ts";
import { tools } from "../src/mcp/tools/index.ts";
import { openControlPanelTool } from "../src/mcp/tools/panel/open-control-panel.ts";
import { panelSnapshotTool } from "../src/mcp/tools/panel/panel-snapshot.ts";
import { AVAILABLE_SKILLS_CAP, type PanelSnapshot } from "../src/mcp/tools/panel/snapshot.ts";
import { setSkillListed } from "../src/services/skill-list.ts";
import type { User } from "../src/context.ts";
import { McpTestSession } from "./helpers.ts";
import { createSkill, createUser, ctxFor, signInUser, uniqueEmail } from "./helpers-sharing.ts";

/** docs/SPEC.md §14.1: the control panel tools and UI resource. */

function toolCtx(user: User): ToolContext {
	return {
		...ctxFor(user),
		canElicit: false,
		confirm: () => Promise.reject(new Error("no elicitation in this test")),
		mcp: { signal: new AbortController().signal, requestId: 1 },
	};
}

async function snapshotFor(user: User): Promise<PanelSnapshot> {
	const result = await panelSnapshotTool.handler({}, toolCtx(user));
	expect(result.isError).toBeFalsy();
	return result.structuredContent as unknown as PanelSnapshot;
}

async function addGrant(skillUuid: string, email: string, by: User): Promise<void> {
	await run(env.DB, "INSERT INTO grants (skill_id, email, granted_by, created_at) VALUES (?, ?, ?, ?)", skillUuid, email, by.id, nowIso());
}

async function softDelete(skillUuid: string): Promise<void> {
	await run(env.DB, "UPDATE skills SET deleted_at = ? WHERE id = ?", nowIso(), skillUuid);
}

/** A viewer (ana), a colleague (bo) and a third person (cy), with skills of every visibility. */
async function world() {
	const ana = await createUser(uniqueEmail("ana"), "Ana");
	const bo = await createUser(uniqueEmail("bo"), "Bo");
	const cy = await createUser(uniqueEmail("cy"));
	const invitee = uniqueEmail("invitee"); // never signs up

	const anaPrivate = await createSkill(ana, "ana-private");
	const anaPeople = await createSkill(ana, "ana-people", { visibility: "people" });
	await addGrant(anaPeople.uuid, bo.email, ana);
	await addGrant(anaPeople.uuid, invitee, ana);
	const anaCompany = await createSkill(ana, "ana-company", { visibility: "company" });
	const anaDeleted = await createSkill(ana, "ana-deleted-secret", { visibility: "company" });
	await softDelete(anaDeleted.uuid);

	const boPrivate = await createSkill(bo, "bo-private-secret");
	await addGrant(boPrivate.uuid, ana.email, bo); // grant on a private skill: does not apply
	const boShared = await createSkill(bo, "bo-shared", { visibility: "people" });
	await addGrant(boShared.uuid, ana.email, bo);
	const boOther = await createSkill(bo, "bo-other-secret", { visibility: "people" });
	await addGrant(boOther.uuid, cy.email, bo);
	const boCompany = await createSkill(bo, "bo-company", { visibility: "company" });
	const boDeleted = await createSkill(bo, "bo-deleted-secret", { visibility: "company" });
	await softDelete(boDeleted.uuid);

	return { ana, bo, cy, invitee, anaPrivate, anaPeople, anaCompany, anaDeleted, boPrivate, boShared, boOther, boCompany, boDeleted };
}

describe("panel_snapshot", () => {
	it("my_skills are only the viewer's live skills, with grants, installs, MCP users and listed", async () => {
		const w = await world();
		// Installs (user × client) and MCP reads by colleagues; the owner's own read is not counted.
		for (const client of ["claude-code", "codex"]) {
			await run(env.DB, "INSERT INTO installs (user_id, skill_id, client, version, installed_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?)", w.bo.id, w.anaPeople.uuid, client, nowIso(), nowIso());
		}
		await run(env.DB, "INSERT INTO skill_uses (user_id, skill_id, version, first_at) VALUES (?, ?, 1, ?)", w.bo.id, w.anaPeople.uuid, nowIso());
		await run(env.DB, "INSERT INTO skill_uses (user_id, skill_id, version, first_at) VALUES (?, ?, 1, ?)", w.ana.id, w.anaPeople.uuid, nowIso());
		await setSkillListed(ctxFor(w.ana), { id: w.anaPrivate.id, listed: false });

		const snapshot = await snapshotFor(w.ana);
		expect(snapshot.me).toMatchObject({ email: w.ana.email, handle: w.ana.handle });
		expect(snapshot.my_skills.map((s) => s.id).sort()).toEqual([w.anaCompany.id, w.anaPeople.id, w.anaPrivate.id].sort());

		const people = snapshot.my_skills.find((s) => s.id === w.anaPeople.id)!;
		expect(people).toMatchObject({
			name: "ana-people",
			description: "Test skill ana-people",
			visibility: "people",
			latest_version: 1,
			installs: 2,
			mcp_users: 1,
			listed: true,
		});
		expect(people.grants).toEqual(
			[
				{ email: w.bo.email, signed_up: true },
				{ email: w.invitee, signed_up: false },
			].sort((a, b) => a.email.localeCompare(b.email)),
		);
		expect(snapshot.my_skills.find((s) => s.id === w.anaPrivate.id)).toMatchObject({ listed: false, grants: [], installs: 0, mcp_users: 0 });
	});

	it("available_skills: only others' skills the viewer can see, with list state", async () => {
		const w = await world();
		// A pref on a skill ana can't see has no effect and must not leak it.
		await run(env.DB, "INSERT INTO skill_list_prefs (user_id, skill_id, state, updated_at) VALUES (?, ?, 'added', ?)", w.ana.id, w.boPrivate.uuid, nowIso());
		await run(env.DB, "INSERT INTO skill_list_prefs (user_id, skill_id, state, updated_at) VALUES (?, ?, 'added', ?)", w.ana.id, w.boOther.uuid, nowIso());

		let snapshot = await snapshotFor(w.ana);
		// Storage is shared within this file, so other tests' company skills are (rightly) visible too.
		const fromThisWorld = snapshot.available_skills.filter((s) => s.author.handle === w.bo.handle || s.author.handle === w.cy.handle);
		expect(fromThisWorld.map((s) => s.id).sort()).toEqual([w.boCompany.id, w.boShared.id].sort());
		expect(snapshot.available_skills.every((s) => s.author.handle !== w.ana.handle)).toBe(true);
		expect(snapshot.truncated).toBe(false);
		expect(snapshot.available_skills.find((s) => s.id === w.boShared.id)).toEqual({
			id: w.boShared.id,
			name: "bo-shared",
			description: "Test skill bo-shared",
			author: { handle: w.bo.handle, display_name: "Bo" },
			access: "shared_with_you",
			latest_version: 1,
			listed: true,
			listed_by_default: true,
			pinned_version: null,
			auto_update: false,
		});
		expect(snapshot.available_skills.find((s) => s.id === w.boCompany.id)).toMatchObject({ access: "company", listed: false, listed_by_default: false });

		await setSkillListed(ctxFor(w.ana), { id: w.boCompany.id, listed: true });
		await setSkillListed(ctxFor(w.ana), { id: w.boShared.id, listed: false });
		snapshot = await snapshotFor(w.ana);
		expect(snapshot.available_skills.find((s) => s.id === w.boCompany.id)).toMatchObject({ listed: true, listed_by_default: false });
		expect(snapshot.available_skills.find((s) => s.id === w.boShared.id)).toMatchObject({ listed: false, listed_by_default: true });
	});

	it("never mentions a skill the viewer can't see, anywhere in the result", async () => {
		const w = await world();
		await run(
			env.DB,
			"INSERT INTO transfers (id, skill_id, from_user, to_email, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, 'awaiting_sender', ?, ?, ?)",
			newId(),
			w.boOther.uuid,
			w.bo.id,
			w.ana.email,
			nowIso(),
			nowIso(),
			new Date(Date.now() + 86_400_000).toISOString(),
		);
		const result = await panelSnapshotTool.handler({}, toolCtx(w.ana));
		const everything = JSON.stringify(result);
		for (const hidden of [w.anaDeleted, w.boPrivate, w.boOther, w.boDeleted]) {
			expect(everything).not.toContain(hidden.id);
			expect(everything).not.toContain(hidden.uuid);
		}
		expect(everything).not.toContain("-secret");
		// Bo sees his own skills, but not ana's private one.
		const bo = JSON.stringify(await snapshotFor(w.bo));
		expect(bo).not.toContain(w.anaPrivate.id);
		expect(bo).not.toContain(w.anaDeleted.id);
	});

	it("transfers split into incoming and outgoing, like list_transfers", async () => {
		const w = await world();
		const expires = new Date(Date.now() + 86_400_000).toISOString();
		const insert = (id: string, skill: string, from: User, to: string, status: string) =>
			run(
				env.DB,
				"INSERT INTO transfers (id, skill_id, from_user, to_email, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				skill,
				from.id,
				to,
				status,
				nowIso(),
				nowIso(),
				expires,
			);
		await insert("t-in", w.boCompany.uuid, w.bo, w.ana.email, "awaiting_recipient");
		await insert("t-out", w.anaCompany.uuid, w.ana, w.cy.email, "awaiting_recipient");
		await insert("t-unconfirmed", w.boShared.uuid, w.bo, w.ana.email, "awaiting_sender"); // recipient can't see it yet

		const snapshot = await snapshotFor(w.ana);
		expect(snapshot.transfers.incoming.map((t) => t.id)).toEqual(["t-in"]);
		expect(snapshot.transfers.incoming[0]).toMatchObject({ skill_id: w.boCompany.id, direction: "incoming", status: "awaiting_recipient", from: { email: w.bo.email } });
		expect(snapshot.transfers.outgoing.map((t) => t.id)).toEqual(["t-out"]);
		expect(snapshot.transfers.outgoing[0]).toMatchObject({ to_email: w.cy.email, direction: "outgoing" });
	});

	it(`caps available_skills at ${AVAILABLE_SKILLS_CAP}, keeping skills shared with the viewer`, async () => {
		const viewer = await createUser(uniqueEmail("cap-viewer"));
		const author = await createUser(uniqueEmail("cap-author"));
		const shared = await createSkill(author, "shared-first", { visibility: "people" });
		await addGrant(shared.uuid, viewer.email, author);
		const now = nowIso();
		const statements: D1PreparedStatement[] = [];
		for (let i = 0; i < AVAILABLE_SKILLS_CAP + 5; i++) {
			statements.push(
				env.DB.prepare(
					"INSERT INTO skills (id, owner_id, name, namespace_handle, description, visibility, latest_version, created_at, updated_at) VALUES (?, ?, ?, ?, 'bulk', 'company', 1, ?, ?)",
				).bind(newId(), author.id, `bulk-${i}`, author.handle, now, now),
			);
		}
		await env.DB.batch(statements);
		const snapshot = await snapshotFor(viewer);
		expect(snapshot.truncated).toBe(true);
		expect(snapshot.available_skills).toHaveLength(AVAILABLE_SKILLS_CAP);
		expect(snapshot.available_skills[0]?.id).toBe(shared.id);
		expect(snapshot.limits).toEqual({ available_skills_cap: 200, invites_per_sender_per_day: 50, transfer_ttl_days: 7, confirmation_ttl_minutes: 15 });
	});

	it("is app-only and read-only", () => {
		expect(panelSnapshotTool.meta).toEqual({ ui: { visibility: ["app"] } });
		expect(panelSnapshotTool.annotations?.readOnlyHint).toBe(true);
	});
});

describe("open_control_panel", () => {
	it("points at the UI resource and is visible to the model and the app", () => {
		expect(openControlPanelTool.meta).toMatchObject({
			ui: { resourceUri: "ui://shareskill/control-panel", visibility: ["model", "app"] },
			"ui/resourceUri": "ui://shareskill/control-panel",
		});
		expect(openControlPanelTool.description).toBe("Open shareskill's control panel to manage your skills, sharing and skill list.");
		const names = tools.map((tool) => tool.name);
		expect(names).toContain("open_control_panel");
		expect(names).toContain("panel_snapshot");
	});

	it("returns the snapshot as structuredContent plus a text summary", async () => {
		const w = await world();
		const result = await openControlPanelTool.handler({}, toolCtx(w.ana));
		const { generated_at: _a, ...opened } = result.structuredContent as unknown as PanelSnapshot;
		const { generated_at: _b, ...direct } = await snapshotFor(w.ana);
		expect(opened).toEqual(direct);
		const text = (result.content[0] as { type: string; text: string }).text;
		expect(text).toContain(`@${w.ana.handle}`);
		expect(text).toContain("3 skills you own");
		expect(text).not.toContain("-secret");
	});
});

describe("ui://shareskill/control-panel", () => {
	it("is registered with the MCP Apps mimeType and a CSP that allows no external domains", () => {
		expect(resources).toContain(controlPanelResource);
		expect(controlPanelResource.uri).toBe("ui://shareskill/control-panel");
		expect(controlPanelResource.mimeType).toBe("text/html;profile=mcp-app");
		expect(controlPanelResource.meta).toMatchObject({ ui: { csp: { connectDomains: [], resourceDomains: [] } } });
	});

	it("is one self-contained HTML document with no external loads", async () => {
		const ana = await createUser(uniqueEmail("res"));
		const contents = await controlPanelResource.read(toolCtx(ana));
		expect("text" in contents).toBe(true);
		const html = (contents as { text: string }).text;
		expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
		expect(html).toContain('<div id="app">');
		expect(html).toMatch(/<script type="module"[^>]*>[\s\S]{1000,}<\/script>/);
		// Nothing that would fetch: no script/link/img/iframe sources, no CSS imports or remote url().
		expect(html).not.toMatch(/<script[^>]+\bsrc\s*=/i);
		expect(html).not.toMatch(/<link\b/i);
		expect(html).not.toMatch(/<(img|iframe|source|video|audio)\b[^>]*\bsrc\s*=\s*["']?https?:/i);
		expect(html).not.toMatch(/@import/i);
		expect(html).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
		expect(html).not.toMatch(/\b(src|href|action)\s*=\s*["']?(https?:)?\/\//i);
		// The only absolute URLs are identifiers baked into libraries (XML namespaces, JSON Schema ids, docs).
		const hosts = new Set([...html.matchAll(/https?:\/\/([^/"'`\s)<>]+)/g)].map((m) => m[1]!));
		for (const host of hosts) {
			expect(["www.w3.org", "json-schema.org", "github.com", "*.example.com", "[${e}]"], `unexpected URL host ${host}`).toContain(host);
		}
	});
});

describe("over MCP", () => {
	it("panel_snapshot works as a normal tool call for the signed-in user", async () => {
		const { token, user } = await signInUser(uniqueEmail("mcp-panel"));
		await createSkill(user, "via-mcp");
		const session = await McpTestSession.connect(token);
		const response = await session.callTool("panel_snapshot");
		expect(response.error).toBeUndefined();
		const snapshot = (response.result as { structuredContent: PanelSnapshot }).structuredContent;
		expect(snapshot.my_skills.map((s) => s.name)).toEqual(["via-mcp"]);
	});

	it("tools/list carries the MCP Apps _meta and resources/read serves the View", async () => {
		const { token } = await signInUser(uniqueEmail("mcp-panel-meta"));
		const session = await McpTestSession.connect(token);
		const list = await session.request("tools/list");
		const listed = list.result!.tools as { name: string; _meta?: Record<string, unknown> }[];
		expect(listed.find((t) => t.name === "open_control_panel")?._meta).toMatchObject({ ui: { resourceUri: "ui://shareskill/control-panel" } });
		expect(listed.find((t) => t.name === "panel_snapshot")?._meta).toMatchObject({ ui: { visibility: ["app"] } });

		const read = await session.request("resources/read", { uri: "ui://shareskill/control-panel" });
		expect(read.error).toBeUndefined();
		const [content] = read.result!.contents as { uri: string; mimeType: string; text: string }[];
		expect(content).toMatchObject({
			uri: "ui://shareskill/control-panel",
			mimeType: "text/html;profile=mcp-app",
			// Hosts read the CSP from the content item first (resources/list is the fallback).
			_meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
		});
		const listing = await session.request("resources/list");
		expect(listing.result!.resources).toContainEqual(
			expect.objectContaining({ uri: "ui://shareskill/control-panel", mimeType: "text/html;profile=mcp-app", _meta: expect.objectContaining({ ui: expect.anything() }) }),
		);
		expect(content!.text.toLowerCase()).toContain("<!doctype html>");
	});
});
