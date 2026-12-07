import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fillPlaceholders, parseSkillMd } from "@skillshare/core";
import selfSkillSource from "../../skills/skillshare/SKILL.md";
import { saveConfig } from "../src/config.ts";
import { MARKER_FILE, rewriteSkillName } from "../src/install.ts";
import { readLockfile } from "../src/lockfile.ts";
import { pathExists } from "../src/fsutil.ts";
import { type FakeServer, loggedInConfig, startFakeServer } from "./fake-server.ts";
import { cli, makeCtx, skillMd, type TestCtx } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
  await server.addSkill("@bob/pdf-forms", [
    { path: "SKILL.md", data: enc(skillMd("pdf-forms").replace("---\n\n", "allowed-tools: Bash(python:*) Read\n---\n\n")) },
    { path: "scripts/fill.py", data: enc("print('hi')\n"), executable: true },
    { path: "reference.md", data: enc("# Ref\n") },
  ], { visibility: "company" });
});
afterAll(() => server.close());

async function setup(): Promise<TestCtx> {
  const ctx = await makeCtx();
  await saveConfig(ctx, loggedInConfig(server));
  return ctx;
}

describe("install", () => {
  it("downloads, verifies and installs with a marker; records lockfile + server install", async () => {
    const ctx = await setup();
    const before = server.state.installs.length;
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "claude-code", "--json");
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const dir = join(ctx.home, ".claude/skills/pdf-forms");
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toContain("name: pdf-forms");
    expect((await stat(join(dir, "scripts/fill.py"))).mode & 0o111).not.toBe(0);
    expect((await stat(join(dir, "reference.md"))).mode & 0o111).toBe(0);
    const marker = JSON.parse(await readFile(join(dir, MARKER_FILE), "utf8"));
    expect(marker).toMatchObject({ id: "@bob/pdf-forms", version: 1 });
    expect(r.json.flags).toEqual({ executables: ["scripts/fill.py"], allowed_tools: "Bash(python:*) Read" });
    // flags were printed before installing (stderr in --json mode)
    expect(r.stderr).toContain("executable files: scripts/fill.py");
    expect(r.stderr).toContain("allowed-tools: Bash(python:*) Read");
    const lock = await readLockfile(ctx);
    expect(lock.skills["@bob/pdf-forms"]).toMatchObject({ version: 1, autoUpdate: false, installs: [{ client: "claude-code", scope: "user", path: dir }] });
    expect(server.state.installs.slice(before)).toEqual([{ id: "@bob/pdf-forms", version: 1, client: "claude-code" }]);
    // nothing left in staging
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(ctx.env.SKILLSHARE_HOME!, "staging"))).toEqual([]);
  });

  it("shares one copy between Claude Code and OpenCode", async () => {
    const ctx = await setup();
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "claude-code", "--client", "opencode", "--json");
    expect(r.code, r.stdout).toBe(0);
    expect(await pathExists(join(ctx.home, ".config/opencode/skills/pdf-forms"))).toBe(false);
    const lock = await readLockfile(ctx);
    expect(lock.skills["@bob/pdf-forms"]!.installs.map((i) => i.client)).toEqual(["claude-code", "opencode"]);
    // uninstalling one client keeps the shared copy
    const u = await cli(ctx, "uninstall", "@bob/pdf-forms", "--client", "claude-code", "--json");
    expect(u.code).toBe(0);
    expect(u.json.results[0].status).toMatch(/kept/);
    expect(await pathExists(join(ctx.home, ".claude/skills/pdf-forms/SKILL.md"))).toBe(true);
    const u2 = await cli(ctx, "uninstall", "@bob/pdf-forms", "--json");
    expect(u2.json.results[0].status).toBe("removed");
    expect(await pathExists(join(ctx.home, ".claude/skills/pdf-forms"))).toBe(false);
    expect((await readLockfile(ctx)).skills["@bob/pdf-forms"]).toBeUndefined();
  });

  it("rejects a bundle whose sha256 does not match and writes nothing", async () => {
    const ctx = await setup();
    server.state.corruptDownloads = true;
    try {
      const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "pi", "--json");
      expect(r.code).toBe(1);
      expect(r.json.error.code).toBe("hash_mismatch");
    } finally {
      server.state.corruptDownloads = false;
    }
    expect(await pathExists(join(ctx.home, ".pi/agent/skills/pdf-forms"))).toBe(false);
    expect((await readLockfile(ctx)).skills).toEqual({});
  });

  it("never touches a directory without a skillshare marker", async () => {
    const ctx = await setup();
    const mine = join(ctx.home, ".claude/skills/pdf-forms");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "SKILL.md"), "my own skill");
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "claude-code", "--json");
    expect(r.code).toBe(6);
    expect(r.json.error.code).toBe("install_conflict");
    expect(r.json.error.hint).toContain("--as");
    expect(await readFile(join(mine, "SKILL.md"), "utf8")).toBe("my own skill");
    // --as installs next to it with the frontmatter name rewritten
    const r2 = await cli(ctx, "install", "@bob/pdf-forms", "--client", "claude-code", "--as", "pdf-forms-bob", "--json");
    expect(r2.code, r2.stdout).toBe(0);
    const copy = await readFile(join(ctx.home, ".claude/skills/pdf-forms-bob/SKILL.md"), "utf8");
    expect(parseSkillMd(copy).frontmatter).toMatchObject({ name: "pdf-forms-bob", "allowed-tools": "Bash(python:*) Read" });
    expect(JSON.parse(await readFile(join(ctx.home, ".claude/skills/pdf-forms-bob", MARKER_FILE), "utf8")).local_name).toBe("pdf-forms-bob");
    expect(await readFile(join(mine, "SKILL.md"), "utf8")).toBe("my own skill");
  });

  it("refuses to overwrite a different skill's install", async () => {
    const ctx = await setup();
    const other = join(ctx.home, ".agents/skills/pdf-forms");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, MARKER_FILE), JSON.stringify({ id: "@carol/pdf-forms", version: 3, sha256: "x" }));
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "codex", "--json");
    expect(r.code).toBe(6);
    expect(r.json.error.message).toContain("@carol/pdf-forms");
  });

  it("uninstall leaves a directory whose marker is gone", async () => {
    const ctx = await setup();
    expect((await cli(ctx, "install", "@bob/pdf-forms", "--client", "pi")).code).toBe(0);
    const dir = join(ctx.home, ".pi/agent/skills/pdf-forms");
    const { rm } = await import("node:fs/promises");
    await rm(join(dir, MARKER_FILE));
    const r = await cli(ctx, "uninstall", "@bob/pdf-forms", "--json");
    expect(r.code).toBe(0);
    expect(r.json.results[0].status).toMatch(/left alone/);
    expect(await pathExists(join(dir, "SKILL.md"))).toBe(true);
  });

  it("uninstall of something not in the lockfile fails clearly", async () => {
    const ctx = await setup();
    const r = await cli(ctx, "uninstall", "@bob/nothing", "--json");
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("not_installed");
  });

  it("installs into the project with --project", async () => {
    const ctx = await setup();
    await mkdir(join(ctx.cwd, ".git"));
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "codex", "--project", "--json");
    expect(r.code, r.stdout).toBe(0);
    expect(await pathExists(join(ctx.cwd, ".agents/skills/pdf-forms/SKILL.md"))).toBe(true);
    expect((await readLockfile(ctx)).skills["@bob/pdf-forms"]!.installs[0]!.scope).toBe("project");
  });

  it("without --client uses detected clients and errors when none", async () => {
    const ctx = await setup();
    const none = await cli(ctx, "install", "@bob/pdf-forms", "--json");
    expect(none.code).toBe(1);
    expect(none.json.error.code).toBe("no_clients");
    await mkdir(join(ctx.home, ".pi/agent"), { recursive: true });
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--json");
    expect(r.code).toBe(0);
    expect(r.json.installed.map((i: { client: string }) => i.client)).toEqual(["pi"]);
  });

  it("requires login", async () => {
    const ctx = await makeCtx();
    const r = await cli(ctx, "install", "@bob/pdf-forms", "--client", "pi", "--json");
    expect(r.code).toBe(4);
    expect(r.json.error.hint).toContain("skillshare login");
  });

  it("install-self-skill writes a spec-valid skill, filled for the server, and is idempotent", async () => {
    const ctx = await makeCtx();
    for (let i = 0; i < 2; i++) {
      const r = await cli(ctx, "install-self-skill", "--client", "pi", "--server", "https://skills.example.com", "--json");
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.json.server).toBe("https://skills.example.com");
    }
    const text = await readFile(join(ctx.home, ".pi/agent/skills/skillshare/SKILL.md"), "utf8");
    const { validateSkillMd } = await import("@skillshare/core");
    const v = validateSkillMd(text, { expectedName: "skillshare" });
    expect(v.errors).toEqual([]);
    expect(text).toBe(fillPlaceholders(selfSkillSource, "https://skills.example.com"));
    expect(text).not.toContain("{{");
    expect(text).toContain("--json");
  });

  it("install-self-skill fills in the logged-in server and writes into every detected client's folder", async () => {
    const ctx = await makeCtx();
    await saveConfig(ctx, loggedInConfig(server));
    await mkdir(join(ctx.home, ".claude"), { recursive: true });
    await mkdir(join(ctx.home, ".pi/agent"), { recursive: true });
    const r = await cli(ctx, "install-self-skill", "--json");
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.json.installed.map((i: { client: string; path: string }) => [i.client, i.path])).toEqual([
      ["claude-code", join(ctx.home, ".claude/skills/skillshare")],
      ["pi", join(ctx.home, ".pi/agent/skills/skillshare")],
    ]);
    const expected = fillPlaceholders(selfSkillSource, server.url);
    for (const dir of [".claude/skills/skillshare", ".pi/agent/skills/skillshare"]) {
      expect(await readFile(join(ctx.home, dir, "SKILL.md"), "utf8")).toBe(expected);
      expect(await pathExists(join(ctx.home, dir, MARKER_FILE))).toBe(true);
    }
    expect(await pathExists(join(ctx.home, ".agents/skills/skillshare"))).toBe(false);
  });

  it("install-self-skill needs a server to fill in", async () => {
    const ctx = await makeCtx();
    const r = await cli(ctx, "install-self-skill", "--client", "pi", "--json");
    expect(r.code).toBe(4);
    expect(r.json.error).toMatchObject({ code: "no_server", hint: expect.stringContaining("--server") });
    expect(await pathExists(join(ctx.home, ".pi/agent/skills/skillshare"))).toBe(false);
  });
});

describe("rewriteSkillName", () => {
  it("rewrites only the frontmatter name", () => {
    const src = "---\nname: a\ndescription: has name: inside\n---\nname: body stays\n";
    const out = rewriteSkillName(src, "b-2");
    expect(out).toBe("---\nname: b-2\ndescription: has name: inside\n---\nname: body stays\n");
  });
  it("handles CRLF and quoted names", () => {
    const out = rewriteSkillName("---\r\nname: 'a'\r\ndescription: d\r\n---\r\n", "zz");
    expect(parseSkillMd(out).frontmatter?.name).toBe("zz");
  });
});
