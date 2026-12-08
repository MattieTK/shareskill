import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { all, first, newId, nowIso, run } from "../src/db.ts";

async function insertUser(email: string, handle: string): Promise<string> {
	const id = newId();
	await run(env.DB, "INSERT INTO users (id, email, handle, created_at) VALUES (?, ?, ?, ?)", id, email, handle, nowIso());
	return id;
}

async function insertSkill(ownerId: string, name: string, description: string): Promise<string> {
	const id = newId();
	const now = nowIso();
	await run(
		env.DB,
		"INSERT INTO skills (id, owner_id, name, namespace_handle, description, visibility, created_at, updated_at) VALUES (?, ?, ?, 'owner', ?, 'private', ?, ?)",
		id,
		ownerId,
		name,
		description,
		now,
		now,
	);
	return id;
}

async function search(query: string): Promise<string[]> {
	const rows = await all<{ skill_id: string }>(env.DB, "SELECT skill_id FROM skills_fts WHERE skills_fts MATCH ? ORDER BY bm25(skills_fts)", query);
	return rows.map((row) => row.skill_id);
}

describe("D1 migrations", () => {
	it("are applied and recorded", async () => {
		const applied = await all<{ name: string }>(env.DB, "SELECT name FROM d1_migrations ORDER BY id");
		expect(applied.map((row) => row.name)).toEqual(["0001_initial.sql", "0002_mcp_skill_list.sql", "0003_mcp_skill_version_pinning.sql"]);
		const tables = await all<{ name: string }>(env.DB, "SELECT name FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'skills_fts_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name");
		expect(tables.map((row) => row.name)).toEqual(
			expect.arrayContaining(["audit_log", "confirmations", "grants", "installs", "invites", "skill_list_prefs", "skill_uses", "skill_versions", "skills", "skills_fts", "transfers", "users"]),
		);
	});

	it("keeps skills_fts in sync through insert, update, soft delete and delete triggers", async () => {
		const owner = await insertUser("fts-owner@example.com", "fts-owner");
		const skill = await insertSkill(owner, "pdf-tools", "Extract tables from invoices");

		expect(await search("invoices")).toEqual([skill]);
		expect(await search("pdf*")).toEqual([skill]);

		await run(env.DB, "UPDATE skills SET description = ? WHERE id = ?", "Summarise quarterly reports", skill);
		expect(await search("invoices")).toEqual([]);
		expect(await search("quarterly")).toEqual([skill]);

		await run(env.DB, "UPDATE skills SET deleted_at = ? WHERE id = ?", nowIso(), skill);
		expect(await search("quarterly")).toEqual([]);

		await run(env.DB, "UPDATE skills SET deleted_at = NULL WHERE id = ?", skill);
		expect(await search("quarterly")).toEqual([skill]);

		await run(env.DB, "DELETE FROM skills WHERE id = ?", skill);
		expect(await search("quarterly")).toEqual([]);
	});

	it("enforces normalized emails, handle charset and visibility values", async () => {
		await expect(insertUser("Upper@Example.com", "upper")).rejects.toThrow(/CHECK constraint failed/);
		await expect(insertUser("ok@example.com", "Not_OK")).rejects.toThrow(/CHECK constraint failed/);
		const owner = await insertUser("vis@example.com", "vis");
		await expect(
			run(
				env.DB,
				"INSERT INTO skills (id, owner_id, name, namespace_handle, visibility, created_at, updated_at) VALUES (?, ?, 'x', 'vis', 'public', ?, ?)",
				newId(),
				owner,
				nowIso(),
				nowIso(),
			),
		).rejects.toThrow(/CHECK constraint failed/);
		expect(await first(env.DB, "SELECT 1 AS ok FROM users WHERE email = ?", "vis@example.com")).toEqual({ ok: 1 });
	});

	it("generates time-ordered UUIDv7 ids", () => {
		const a = newId();
		const b = newId();
		expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(a.slice(0, 13) <= b.slice(0, 13)).toBe(true);
	});
});
