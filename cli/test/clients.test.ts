import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseClientList, planTargets, projectRoot, resolveClients } from "../src/clients/index.ts";
import { saveConfig } from "../src/config.ts";
import { cli, makeCtx } from "./helpers.ts";

describe("client paths", () => {
  it("uses the documented defaults under a fake home", async () => {
    const ctx = await makeCtx();
    const h = ctx.home;
    const byId = Object.fromEntries((await resolveClients(ctx, {})).map((c) => [c.id, c]));
    expect(byId["claude-code"]!.userDir).toBe(join(h, ".claude/skills"));
    expect(byId["claude-code"]!.projectDir).toBe(".claude/skills");
    expect(byId.codex!.userDir).toBe(join(h, ".agents/skills"));
    expect(byId.codex!.projectDir).toBe(".agents/skills");
    expect(byId.codex!.userReads).toContain(join(h, ".codex/skills"));
    expect(byId.opencode!.userDir).toBe(join(h, ".config/opencode/skills"));
    expect(byId.opencode!.projectDir).toBe(".opencode/skills");
    expect(byId.opencode!.userReads).toEqual(expect.arrayContaining([join(h, ".claude/skills"), join(h, ".agents/skills")]));
    expect(byId.pi!.userDir).toBe(join(h, ".pi/agent/skills"));
    expect(byId.pi!.projectDir).toBe(".pi/skills");
    expect(byId.pi!.userReads).toContain(join(h, ".agents/skills"));
    expect(byId.pi!.userReads).not.toContain(join(h, ".claude/skills"));
    for (const c of Object.values(byId)) expect(c.detected).toBe(false);
  });

  it("follows the clients' own relocation env vars", async () => {
    const ctx = await makeCtx({ envExtra: { CLAUDE_CONFIG_DIR: "/cc", CODEX_HOME: "/cx", XDG_CONFIG_HOME: "/xdg", PI_CODING_AGENT_DIR: "/piagent" } });
    const byId = Object.fromEntries((await resolveClients(ctx, {})).map((c) => [c.id, c]));
    expect(byId["claude-code"]!.userDir).toBe("/cc/skills");
    expect(byId["claude-code"]!.hook.file).toBe("/cc/settings.json");
    expect(byId.codex!.userReads).toContain("/cx/skills");
    expect(byId.codex!.hook.file).toBe("/cx/hooks.json");
    expect(byId.opencode!.userDir).toBe("/xdg/opencode/skills");
    expect(byId.opencode!.userReads).toContain("/cc/skills");
    expect(byId.pi!.userDir).toBe("/piagent/skills");
  });

  it("honours SKILLSHARE_<CLIENT>_*_DIR env and config overrides (env wins)", async () => {
    const ctx = await makeCtx({ envExtra: { SKILLSHARE_CODEX_USER_DIR: "~/my-codex-skills", SKILLSHARE_PI_PROJECT_DIR: "tools/pi-skills" } });
    const config = { clients: { codex: { userDir: "/ignored" }, opencode: { userDir: "~/oc", disabled: true }, "claude-code": { projectDir: "agents/claude" } } };
    const byId = Object.fromEntries((await resolveClients(ctx, config)).map((c) => [c.id, c]));
    expect(byId.codex!.userDir).toBe(join(ctx.home, "my-codex-skills"));
    expect(byId.codex!.overridden.userDir).toBe("env");
    expect(byId.pi!.projectDir).toBe("tools/pi-skills");
    expect(byId.opencode!.userDir).toBe(join(ctx.home, "oc"));
    expect(byId.opencode!.disabled).toBe(true);
    expect(byId["claude-code"]!.projectDir).toBe("agents/claude");
  });

  it("detects clients by config dir or by binary on PATH", async () => {
    const ctx = await makeCtx();
    await mkdir(join(ctx.home, ".claude"), { recursive: true });
    const bin = ctx.env.PATH!;
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "pi"), "#!/bin/sh\n");
    await chmod(join(bin, "pi"), 0o755);
    await writeFile(join(bin, "codex"), "not executable");
    const byId = Object.fromEntries((await resolveClients(ctx, {})).map((c) => [c.id, c]));
    expect(byId["claude-code"]!.detected).toBe(true);
    expect(byId.pi!.detected).toBe(true);
    expect(byId.pi!.detectedBy[0]).toMatch(/^binary /);
    expect(byId.codex!.detected).toBe(false);
    expect(byId.opencode!.detected).toBe(false);
    const disabled = Object.fromEntries((await resolveClients(ctx, { clients: { pi: { disabled: true } } })).map((c) => [c.id, c]));
    expect(disabled.pi!.detected).toBe(false);
  });

  it("plans shared copies instead of duplicates", async () => {
    const ctx = await makeCtx();
    const all = await resolveClients(ctx, {});
    const pick = (...ids: string[]) => all.filter((c) => ids.includes(c.id));
    const h = ctx.home;

    const a = planTargets(pick("claude-code", "opencode"), "user", ctx.cwd, "x");
    expect(a.map((t) => [t.client.id, t.path, t.sharedWith])).toEqual([
      ["claude-code", join(h, ".claude/skills/x"), undefined],
      ["opencode", join(h, ".claude/skills/x"), "claude-code"],
    ]);
    const b = planTargets(pick("codex", "pi", "opencode"), "user", ctx.cwd, "x");
    expect(new Set(b.map((t) => t.path))).toEqual(new Set([join(h, ".agents/skills/x")]));
    const c = planTargets(pick("opencode"), "user", ctx.cwd, "x");
    expect(c[0]!.path).toBe(join(h, ".config/opencode/skills/x"));
    const d = planTargets(pick("claude-code", "pi"), "project", "/repo", "x");
    expect(d.map((t) => t.path)).toEqual(["/repo/.claude/skills/x", "/repo/.pi/skills/x"]);
    // An existing install for another client is reused by a client that reads it.
    const e = planTargets(pick("pi"), "user", ctx.cwd, "x", [{ client: "codex", path: join(h, ".agents/skills/x") }]);
    expect(e[0]).toMatchObject({ path: join(h, ".agents/skills/x"), sharedWith: "codex" });
  });

  it("does not share with Claude dirs when OpenCode is told not to read them", async () => {
    const ctx = await makeCtx({ envExtra: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" } });
    const all = await resolveClients(ctx, {});
    const plan = planTargets(all.filter((c) => c.id === "claude-code" || c.id === "opencode"), "user", ctx.cwd, "x");
    expect(plan[1]!.path).toBe(join(ctx.home, ".config/opencode/skills/x"));
  });

  it("parses --client lists and refuses chatgpt", () => {
    expect(parseClientList(["claude,codex", "pi"])).toEqual(["claude-code", "codex", "pi"]);
    expect(parseClientList(["all"])).toEqual(["claude-code", "codex", "opencode", "pi"]);
    expect(() => parseClientList(["chatgpt"])).toThrow(/no local filesystem/);
    expect(() => parseClientList(["vim"])).toThrow(/Unknown client/);
  });

  it("finds the project root via .git", async () => {
    const ctx = await makeCtx();
    await mkdir(join(ctx.cwd, ".git"));
    await mkdir(join(ctx.cwd, "a/b"), { recursive: true });
    expect(await projectRoot({ ...ctx, cwd: join(ctx.cwd, "a/b") })).toBe(ctx.cwd);
  });

  it("`clients --json` lists every client with sources", async () => {
    const ctx = await makeCtx();
    await saveConfig(ctx, {});
    const r = await cli(ctx, "clients", "--json");
    expect(r.code).toBe(0);
    expect(r.json.clients.map((c: { id: string }) => c.id)).toEqual(["claude-code", "codex", "opencode", "pi"]);
    for (const c of r.json.clients) expect(c.sources.length).toBeGreaterThan(0);
  });
});
