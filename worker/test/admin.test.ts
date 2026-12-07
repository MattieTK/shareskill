import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAppContext } from "../src/context.ts";
import { first, run } from "../src/db.ts";
import { AppError } from "../src/errors.ts";
import { getAdminStats, PRIVATE_SKILL_LABEL, REDACTED, redactActivity, type AdminStats } from "../src/services/admin.ts";
import { CookieJar, ORIGIN, workerFetch } from "./helpers.ts";

// Storage is shared by the tests in this file, so tests that change data run
// after the exact-totals test and use their own rows.

const ADMIN = "admin@example.com";
const NON_ADMIN = "regular.user@example.com";

/** Marker strings that must never appear in admin output. */
const SECRET_MARKERS = [
	"zqprivname",
	"zqprivdesc",
	"zqpeoplename",
	"zqpeopledesc",
	"zqdeletedname",
	"zqdeleteddesc",
	"zqdetailmarker",
	"zqsharetarget",
	"zqmovedname",
	"zqmoveddesc",
];

async function browserSession(email: string): Promise<CookieJar> {
	const jar = new CookieJar();
	const response = await workerFetch("/login", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
		body: new URLSearchParams({ email, return_to: "/admin" }),
	});
	expect(response.status).toBe(302);
	jar.store(response);
	expect(jar.has("__Host-skillshare-session")).toBe(true);
	return jar;
}

async function userId(email: string): Promise<string> {
	const row = await first<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = ?", email);
	return row!.id;
}

const T = "2026-01-01T00:00:00.000Z";
let auditSeq = 0;

async function seedUser(id: string, email: string, handle: string, lastSeen: string | null): Promise<void> {
	await run(env.DB, "INSERT INTO users (id, email, handle, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)", id, email, handle, T, lastSeen);
}

async function seedSkill(id: string, owner: string, ns: string, name: string, description: string, visibility: string, deleted = false): Promise<void> {
	await run(
		env.DB,
		"INSERT INTO skills (id, owner_id, name, namespace_handle, description, visibility, latest_version, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
		id,
		owner,
		name,
		ns,
		description,
		visibility,
		T,
		T,
		deleted ? T : null,
	);
}

async function seedVersion(skillId: string, version: number, publishedBy: string): Promise<void> {
	await run(
		env.DB,
		"INSERT INTO skill_versions (skill_id, version, sha256, size_bytes, file_count, manifest_json, frontmatter_json, r2_key, changelog, published_by, created_at) VALUES (?, ?, 'x', 1, 1, '[]', ?, 'k', ?, ?, ?)",
		skillId,
		version,
		JSON.stringify({ name: "zqprivname", description: "zqprivdesc" }),
		"zqprivdesc changelog",
		publishedBy,
		T,
	);
}

async function seedInstall(user: string, skill: string, client: string): Promise<void> {
	await run(env.DB, "INSERT INTO installs (user_id, skill_id, client, version, installed_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?)", user, skill, client, T, T);
}

async function seedAudit(actor: string | null, action: string, skillId: string | null, targetEmail: string | null, detail: Record<string, unknown>): Promise<void> {
	auditSeq++;
	// Far-future timestamps so these rows are the most recent entries.
	const at = `2099-01-01T00:00:${String(auditSeq).padStart(2, "0")}.000Z`;
	await run(
		env.DB,
		"INSERT INTO audit_log (id, at, actor_id, action, skill_id, target_email, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
		`audit-${auditSeq}`,
		at,
		actor,
		action,
		skillId,
		targetEmail,
		JSON.stringify(detail),
	);
}

async function adminHtml(jar: CookieJar): Promise<string> {
	const response = await workerFetch("/admin", { headers: { Cookie: jar.header() } });
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toContain("text/html");
	return response.text();
}

async function adminJson(jar: CookieJar): Promise<{ text: string; body: AdminStats }> {
	const response = await workerFetch("/admin/stats.json", { headers: { Cookie: jar.header() } });
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const text = await response.text();
	return { text, body: JSON.parse(text) as AdminStats };
}

function expectNoMarkers(output: string): void {
	for (const marker of SECRET_MARKERS) expect(output, `leaked ${marker}`).not.toContain(marker);
}

let adminJar: CookieJar;
let userJar: CookieJar;

beforeAll(async () => {
	adminJar = await browserSession(ADMIN);
	userJar = await browserSession(NON_ADMIN);

	// Users: alice (active), bob (stale), carol (never seen). Plus admin + regular (logged in now).
	await seedUser("u-alice", "alice@example.com", "alice", new Date().toISOString());
	await seedUser("u-bob", "bob@example.com", "bob", "2020-01-01T00:00:00.000Z");
	await seedUser("u-carol", "carol@example.com", "carol", null);

	// Skills: two company (one by alice, one by bob), one private, one people, one deleted company.
	await seedSkill("s-co1", "u-alice", "alice", "deploy-helper", "Helps deploy things", "company");
	await seedSkill("s-co2", "u-bob", "bob", "lint-fixer", "Fixes lint", "company");
	await seedSkill("s-priv", "u-alice", "alice", "zqprivname", "zqprivdesc secret plans", "private");
	await seedSkill("s-people", "u-bob", "bob", "zqpeoplename", "zqpeopledesc for a few", "people");
	await seedSkill("s-del", "u-alice", "alice", "zqdeletedname", "zqdeleteddesc", "company", true);

	await seedVersion("s-co1", 1, "u-alice");
	await seedVersion("s-co1", 2, "u-alice");
	await seedVersion("s-co2", 1, "u-bob");
	await seedVersion("s-priv", 1, "u-alice");
	await seedVersion("s-people", 1, "u-bob");
	await seedVersion("s-del", 1, "u-alice");

	await run(env.DB, "INSERT INTO grants (skill_id, email, granted_by, created_at) VALUES ('s-people', 'zqsharetarget@example.com', 'u-bob', ?)", T);
	await run(env.DB, "INSERT INTO grants (skill_id, email, granted_by, created_at) VALUES ('s-people', 'carol@example.com', 'u-bob', ?)", T);

	// Installs: co1 ×3, co2 ×1, priv ×2, people ×1, deleted ×1 = 8.
	await seedInstall("u-alice", "s-co1", "claude-code");
	await seedInstall("u-bob", "s-co1", "codex");
	await seedInstall("u-carol", "s-co1", "claude-code");
	await seedInstall("u-carol", "s-co2", "claude-code");
	await seedInstall("u-alice", "s-priv", "claude-code");
	await seedInstall("u-alice", "s-priv", "opencode");
	await seedInstall("u-carol", "s-people", "codex");
	await seedInstall("u-bob", "s-del", "claude-code");

	// Transfers: one pending, one pending but expired, one accepted.
	const future = "2099-01-01T00:00:00.000Z";
	await run(
		env.DB,
		`INSERT INTO transfers (id, skill_id, from_user, to_email, status, created_at, updated_at, expires_at) VALUES
  ('t1', 's-co2', 'u-bob', 'alice@example.com', 'awaiting_recipient', ?1, ?1, ?2),
  ('t2', 's-priv', 'u-alice', 'bob@example.com', 'awaiting_sender', ?1, ?1, ?1),
  ('t3', 's-people', 'u-bob', 'carol@example.com', 'accepted', ?1, ?1, ?2)`,
		T,
		future,
	);

	// Audit: shares of private/people skills with detail_json carrying names and emails.
	await seedAudit("u-bob", "skill.shared", "s-people", "zqsharetarget@example.com", { name: "zqpeoplename", email: "zqsharetarget@example.com" });
	await seedAudit("u-alice", "skill.published", "s-priv", null, { name: "zqprivname", description: "zqprivdesc", note: "zqdetailmarker" });
	await seedAudit("u-alice", "skill.deleted", "s-del", null, { name: "zqdeletedname" });
	await seedAudit("u-alice", "skill.published", "s-co1", null, { name: "deploy-helper", extra: "zqdetailmarker" });
	await seedAudit("u-bob", "transfer.requested", "s-co2", "alice@example.com", { to: "alice@example.com", zq: "zqdetailmarker" });
	await seedAudit("u-carol", "invite.sent", null, "carol@example.com", { from: "zqdetailmarker" });
	await seedAudit(null, "zqdetailmarker<script>", null, null, {});
});

describe("admin access", () => {
	it("redirects an unauthenticated browser to login, for the page and the JSON", async () => {
		for (const path of ["/admin", "/admin/stats.json"]) {
			const response = await workerFetch(path);
			expect(response.status).toBe(302);
			const location = new URL(response.headers.get("Location")!);
			expect(location.pathname).toBe("/login");
			expect(location.searchParams.get("return_to")).toBe(path);
		}
	});

	it("gives a signed-in non-admin 403 on the page and the JSON, without data", async () => {
		const page = await workerFetch("/admin", { headers: { Cookie: userJar.header(), Accept: "text/html" } });
		expect(page.status).toBe(403);
		const pageText = await page.text();
		expect(pageText).not.toContain("deploy-helper");
		expect(pageText).not.toContain("Top publishers");

		const json = await workerFetch("/admin/stats.json", { headers: { Cookie: userJar.header() } });
		expect(json.status).toBe(403);
		expect(await json.json()).toEqual({ error: { code: "forbidden", message: "Admins only." } });
	});

	it("refuses non-admins in the service too", async () => {
		const user = { id: await userId(NON_ADMIN), email: NON_ADMIN, handle: "regular-user", displayName: null };
		await expect(getAdminStats(createAppContext(env, user))).rejects.toBeInstanceOf(AppError);
	});

	it("serves the page to an admin, with the HTML security headers", async () => {
		const response = await workerFetch("/admin", { headers: { Cookie: adminJar.header() } });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		// Regression: "no-referrer" makes browsers send `Origin: null` on same-origin
		// form posts, so the consent and confirm forms were refused in real browsers.
		expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
	});
});

describe("admin stats", () => {
	it("shows the totals", async () => {
		const { body } = await adminJson(adminJar);
		expect(body.totals).toEqual({
			users: 5, // admin, regular, alice, bob, carol
			active_users_30d: 3, // admin + regular (just logged in) + alice
			skills: { total: 4, private: 1, people: 1, company: 2 },
			versions: 6,
			grants: 2,
			installs: {
				total: 8,
				by_client: [
					{ client: "claude-code", installs: 5 },
					{ client: "codex", installs: 2 },
					{ client: "opencode", installs: 1 },
				],
				non_company: 4,
			},
			pending_transfers: 1,
		});
		expect(body.top_skills).toEqual([
			{ id: "@alice/deploy-helper", owner_email: "alice@example.com", owner_handle: "alice", installs: 3 },
			{ id: "@bob/lint-fixer", owner_email: "bob@example.com", owner_handle: "bob", installs: 1 },
		]);
		expect(body.top_publishers.slice(0, 2)).toEqual([
			{ email: "alice@example.com", handle: "alice", skills: 2, versions: 4 },
			{ email: "bob@example.com", handle: "bob", skills: 2, versions: 2 },
		]);
		expect(body.top_installers[0]).toEqual({ email: "alice@example.com", handle: "alice", installs: 3, skills: 2 });
		expect(body.top_installers.map((row) => row.handle).sort()).toEqual(["alice", "bob", "carol"]);

		const page = await adminHtml(adminJar);
		expect(page).toContain("Top publishers");
		expect(page).toContain("@alice/deploy-helper");
		expect(page).toContain("4 installs of non-public skills");
		expect(page).toContain("Anyone with access to the Cloudflare account");
		expect(page).toContain("prefers-color-scheme:dark");
		expect(page).toContain('name="viewport"');
		expect(page).not.toMatch(/<script/i);
	});

	it("never shows names or descriptions of private, people-shared or deleted skills", async () => {
		expectNoMarkers(await adminHtml(adminJar));
		expectNoMarkers((await adminJson(adminJar)).text);
	});
});

describe("audit redaction", () => {
	it("redacts non-company skills, other people's emails and detail_json", async () => {
		const { body, text } = await adminJson(adminJar);
		const page = await adminHtml(adminJar);
		for (const output of [text, page]) {
			expectNoMarkers(output);
			expect(output).not.toContain("detail_json");
		}
		expect(page).not.toContain("&lt;script");

		const recent = body.recent_activity.slice(0, 7);
		expect(recent).toEqual([
			{ at: "2099-01-01T00:00:07.000Z", actor_email: null, action: "(other)", skill: null, target_email: null },
			{ at: "2099-01-01T00:00:06.000Z", actor_email: "carol@example.com", action: "invite.sent", skill: null, target_email: "carol@example.com" },
			{ at: "2099-01-01T00:00:05.000Z", actor_email: "bob@example.com", action: "transfer.requested", skill: "@bob/lint-fixer", target_email: REDACTED },
			{ at: "2099-01-01T00:00:04.000Z", actor_email: "alice@example.com", action: "skill.published", skill: "@alice/deploy-helper", target_email: null },
			{ at: "2099-01-01T00:00:03.000Z", actor_email: "alice@example.com", action: "skill.deleted", skill: PRIVATE_SKILL_LABEL, target_email: null },
			{ at: "2099-01-01T00:00:02.000Z", actor_email: "alice@example.com", action: "skill.published", skill: PRIVATE_SKILL_LABEL, target_email: null },
			{ at: "2099-01-01T00:00:01.000Z", actor_email: "bob@example.com", action: "skill.shared", skill: PRIVATE_SKILL_LABEL, target_email: REDACTED },
		]);
		for (const entry of body.recent_activity) expect(Object.keys(entry).sort()).toEqual(["action", "actor_email", "at", "skill", "target_email"]);
	});

	it("redacts a skill once it moves from company to private", async () => {
		await seedSkill("s-moved", "u-bob", "bob", "zqmovedname", "zqmoveddesc", "company");
		await seedAudit("u-bob", "skill.published", "s-moved", null, {});
		await seedInstall("u-alice", "s-moved", "claude-code");

		const before = await adminJson(adminJar);
		expect(before.body.recent_activity[0]).toMatchObject({ skill: "@bob/zqmovedname" });
		expect(before.body.top_skills.map((row) => row.id)).toContain("@bob/zqmovedname");
		expect(await adminHtml(adminJar)).toContain("@bob/zqmovedname");

		await run(env.DB, "UPDATE skills SET visibility = 'private' WHERE id = 's-moved'");

		const after = await adminJson(adminJar);
		expect(after.body.recent_activity[0]).toMatchObject({ action: "skill.published", skill: PRIVATE_SKILL_LABEL });
		expect(after.body.top_skills.map((row) => row.id)).not.toContain("@bob/zqmovedname");
		expect(after.body.totals.installs.non_company).toBe(before.body.totals.installs.non_company + 1);
		expectNoMarkers(after.text);
		expectNoMarkers(await adminHtml(adminJar));
	});

	it("limits recent activity to 100 entries", async () => {
		const { body } = await adminJson(adminJar);
		expect(body.recent_activity.length).toBeLessThanOrEqual(100);
	});

	it("redactActivity: target email only when it is the actor's own", () => {
		const base = { at: T, action: "skill.shared", skill_id: null, skill_ns: null, skill_name: null, skill_visibility: null, skill_deleted_at: null };
		expect(redactActivity({ ...base, actor_email: "a@example.com", target_email: "a@example.com" }).target_email).toBe("a@example.com");
		expect(redactActivity({ ...base, actor_email: "a@example.com", target_email: "b@example.com" }).target_email).toBe(REDACTED);
		expect(redactActivity({ ...base, actor_email: null, target_email: "b@example.com" }).target_email).toBe(REDACTED);
		// A skill row that no longer exists is redacted, not dropped.
		expect(redactActivity({ ...base, actor_email: null, target_email: null, skill_id: "gone" }).skill).toBe(PRIVATE_SKILL_LABEL);
		expect(redactActivity({ ...base, skill_id: "x", skill_ns: "n", skill_name: "m", skill_visibility: "people", actor_email: null, target_email: null }).skill).toBe(PRIVATE_SKILL_LABEL);
	});
});
