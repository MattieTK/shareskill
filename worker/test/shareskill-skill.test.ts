import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { fillPlaceholders, sha256Hex, utf8Encode } from "@shareskill/core";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import source from "../../skills/shareskill/SKILL.md?raw";
import { all } from "../src/db.ts";
import { shareskillSkillSource } from "../src/mcp/skills.ts";
import { shareskillSkillFile, shareskillSkillMarkdown } from "../src/services/shareskill-skill.ts";
import { McpTestSession, ORIGIN, v2Client } from "./helpers.ts";
import { callToolJson, callToolText, publishViaMcp, signInUser, skillFiles } from "./helpers-skills.ts";

/**
 * The built-in shareskill skill (docs/SPEC.md §15): the skills extension's
 * `_builtin` entry and the `setup_shareskill` tool.
 */

const BUILTIN_URI = "skill://localhost/_builtin/shareskill/SKILL.md";

describe("shareskillSkillMarkdown", () => {
	it("is skills/shareskill/SKILL.md with every placeholder filled", async () => {
		const text = shareskillSkillMarkdown(ORIGIN);
		expect(text).toBe(fillPlaceholders(source, ORIGIN));
		expect(text).not.toContain("{{");
		expect(shareskillSkillMarkdown("https://skills.example.com/ignored/path")).not.toContain("{{");
		const file = await shareskillSkillFile(ORIGIN);
		expect(file).toMatchObject({ text, size: utf8Encode(text).byteLength, sha256: await sha256Hex(utf8Encode(text)) });
		expect(file.frontmatter.name).toBe("shareskill");
	});
});

describe("skills extension: the built-in shareskill skill", () => {
	it("is listed for a user with no skills, with a digest that matches the served content, and reads aren't counted", async () => {
		const user = await signInUser("builtin-empty@example.com");
		const mcp = await v2Client(user.token);
		const skills = new SkillsClient(mcp.client);
		const { skills: entries } = await skills.list();
		expect(entries).toHaveLength(1);
		const entry = entries[0]!;
		const text = shareskillSkillMarkdown(ORIGIN);
		const bytes = utf8Encode(text);
		expect(entry).toEqual({
			uri: BUILTIN_URI,
			frontmatter: expect.objectContaining({ name: "shareskill", description: expect.any(String) }),
			resources: [{ uri: BUILTIN_URI, digest: `sha256:${await sha256Hex(bytes)}`, size: bytes.byteLength }],
			_meta: { "io.shareskill/builtin": true },
		});
		expect((await skills.get(BUILTIN_URI)).skill).toEqual(entry);
		// SkillsClient.read verifies size, digest and frontmatter against the entry.
		const read = await skills.read(entry);
		expect(read).toMatchObject({ verified: true, text });
		expect(read.text).not.toContain("{{");
		expect(await all(env.DB, "SELECT 1 FROM skill_uses WHERE user_id = ?", user.ctx.user.id)).toHaveLength(0);
		await mcp.close();
	});

	it("leads the first page for a user with skills, and only the first page", async () => {
		const user = await signInUser("builtin-owner@example.com");
		await publishViaMcp(user.token, skillFiles("mine-a"));
		const source = shareskillSkillSource(async () => user.ctx);
		const first = await source.list({}, {} as never);
		expect(first.skills.map((skill) => skill.uri)).toEqual([BUILTIN_URI, "skill://localhost/builtin-owner/mine-a/SKILL.md"]);
		const cursor = btoa(JSON.stringify(["builtin-owner", "mine-a"])).replace(/=+$/, "");
		expect((await source.list({ cursor }, {} as never)).skills).toEqual([]);
	});

	it("can't be hidden: set_skill_listed doesn't accept it, and hiding everything else leaves it listed", async () => {
		const user = await signInUser("builtin-hide@example.com");
		await publishViaMcp(user.token, skillFiles("hide-me"));
		const session = await McpTestSession.connect(user.token);
		for (const id of ["@_builtin/shareskill", "_builtin/shareskill", "shareskill"]) {
			expect(await callToolJson(session, "set_skill_listed", { id, listed: false }), id).toMatchObject({ error: { code: expect.any(String) } });
		}
		expect(await callToolJson(session, "set_skill_listed", { id: "@builtin-hide/hide-me", listed: false })).toMatchObject({ listed: false });
		const listing = await session.request("skills/list");
		expect(listing.result).toMatchObject({ skills: [{ uri: BUILTIN_URI }] });
		expect((listing.result!.skills as unknown[]).length).toBe(1);
	});

	it("nothing else under _builtin resolves, with the same errors as a nonexistent skill", async () => {
		const user = await signInUser("builtin-other@example.com");
		const source = shareskillSkillSource(async () => user.ctx);
		for (const target of [
			"skill://localhost/_builtin/other/SKILL.md",
			"skill://localhost/_builtin/shareskill/other.md",
			"skill://localhost/_builtin/shareskill/references/SKILL.md",
			"skill://localhost/_builtin/shareskill/",
			"skill://localhost/_builtin/x/../shareskill/SKILL.md",
			"skill://localhost/_BUILTIN/shareskill/SKILL.md",
			"skill://evil.example/_builtin/shareskill/SKILL.md",
		]) {
			expect(await source.get(target, {} as never), target).toBeUndefined();
			expect(await source.read(target, {} as never), target).toBeUndefined();
		}
		const mcp = await v2Client(user.token);
		const skills = new SkillsClient(mcp.client);
		const errorOf = (target: string) =>
			skills.get(target).then(
				() => "served",
				(error: { code?: number; message?: string }) => ({ code: error.code, message: String(error.message).replaceAll(target, "<uri>") }),
			);
		const nonexistent = await errorOf("skill://localhost/nobody/nothing/SKILL.md");
		expect(await errorOf("skill://localhost/_builtin/other/SKILL.md")).toEqual(nonexistent);
		await mcp.close();
	});

	it("is served to legacy-era clients too", async () => {
		const user = await signInUser("builtin-legacy@example.com");
		const session = await McpTestSession.connect(user.token);
		const read = await session.request("resources/read", { uri: BUILTIN_URI });
		expect(read.result).toMatchObject({ contents: [{ uri: BUILTIN_URI, mimeType: "text/markdown", text: shareskillSkillMarkdown(ORIGIN) }] });
	});
});

describe("setup_shareskill", () => {
	const expected = {
		"claude-code": { path: "~/.claude/skills/shareskill/SKILL.md", project_path: ".claude/skills/shareskill/SKILL.md", read_by: ["claude-code", "opencode"] },
		codex: { path: "~/.agents/skills/shareskill/SKILL.md", project_path: ".agents/skills/shareskill/SKILL.md", read_by: ["codex", "opencode", "pi"] },
		opencode: { path: "~/.config/opencode/skills/shareskill/SKILL.md", project_path: ".opencode/skills/shareskill/SKILL.md", read_by: ["opencode"] },
		pi: { path: "~/.pi/agent/skills/shareskill/SKILL.md", project_path: ".pi/skills/shareskill/SKILL.md", read_by: ["pi"] },
	} as const;

	it("is a read-only tool", async () => {
		const user = await signInUser("setup-list@example.com");
		const session = await McpTestSession.connect(user.token);
		const tools = (await session.request("tools/list")).result!.tools as { name: string; description: string; annotations?: { readOnlyHint?: boolean } }[];
		const tool = tools.find((t) => t.name === "setup_shareskill")!;
		expect(tool).toMatchObject({ description: "Get the shareskill skill and setup steps for this agent.", annotations: { readOnlyHint: true } });
	});

	it("returns the filled skill and the folder for each client", async () => {
		const user = await signInUser("setup-client@example.com");
		const session = await McpTestSession.connect(user.token);
		const file = await shareskillSkillFile(ORIGIN);
		for (const [client, target] of Object.entries(expected)) {
			const result = await callToolJson(session, "setup_shareskill", { client });
			expect(result, client).toMatchObject({
				client,
				skill: { name: "shareskill", uri: BUILTIN_URI, sha256: file.sha256, size: file.size, content: file.text },
				save_to: [{ client, folder: target.path.replace(/\/SKILL\.md$/, ""), ...target }],
				skills_over_mcp: expect.any(String),
				cli: { command: "shareskill install-self-skill", login: `shareskill login --server ${ORIGIN}`, guide: `${ORIGIN}/`, install: expect.any(Array) },
				reload: expect.stringContaining("new session"),
			});
			expect(result).not.toHaveProperty("generic");
			expect(JSON.stringify(result)).not.toContain("{{");
			const text = await callToolText(session, "setup_shareskill", { client });
			expect(text).toContain(target.path);
			expect(text).toContain("shareskill install-self-skill");
			expect(text).toContain(`----- begin SKILL.md (sha256 ${file.sha256}, ${file.size} bytes) -----\n${file.text.replace(/\n$/, "")}\n----- end SKILL.md -----`);
			expect(text).not.toContain("<untrusted-skill-content");
		}
		expect((await callToolJson(session, "setup_shareskill", { client: "claude-code" })).skills_over_mcp).toContain("optional");
		expect((await callToolJson(session, "setup_shareskill", { client: "pi" })).skills_over_mcp).toContain("does not load skills over MCP");
	});

	it("lists every folder plus ~/.agents/skills for other or unknown clients", async () => {
		const user = await signInUser("setup-other@example.com");
		const session = await McpTestSession.connect(user.token);
		for (const args of [{ client: "other" }, {}]) {
			const result = await callToolJson(session, "setup_shareskill", args);
			expect(result.client).toBe("other");
			expect((result.save_to as { client: string; path: string }[]).map((t) => [t.client, t.path])).toEqual(Object.entries(expected).map(([id, t]) => [id, t.path]));
			expect(result.generic).toEqual({ folder: "~/.agents/skills/shareskill", path: "~/.agents/skills/shareskill/SKILL.md", read_by: ["codex", "opencode", "pi"] });
			const text = await callToolText(session, "setup_shareskill", args);
			expect(text).toContain("~/.agents/skills/shareskill/SKILL.md");
			expect(text).not.toContain("{{");
		}
		const bad = await session.callTool("setup_shareskill", { client: "chatgpt" });
		expect(JSON.stringify(bad)).toMatch(/error|invalid/i);
	});
});
