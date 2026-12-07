import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pathExists } from "../src/fsutil.ts";
import { cli, makeCtx } from "./helpers.ts";

describe("hooks", () => {
  it("claude-code: idempotent install that preserves existing settings, clean uninstall", async () => {
    const ctx = await makeCtx();
    const file = join(ctx.home, ".claude/settings.json");
    await mkdir(join(ctx.home, ".claude"), { recursive: true });
    const original = {
      model: "opus",
      permissions: { allow: ["Bash(ls:*)"] },
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo hi" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }],
      },
    };
    await writeFile(file, JSON.stringify(original, null, 2));

    const r1 = await cli(ctx, "hooks", "install", "--client", "claude-code", "--json");
    expect(r1.code).toBe(0);
    expect(r1.json.changes[0]).toMatchObject({ client: "claude-code", status: "added", file });
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after.model).toBe("opus");
    expect(after.permissions).toEqual(original.permissions);
    expect(after.hooks.PreToolUse).toEqual(original.hooks.PreToolUse);
    expect(after.hooks.SessionStart[0]).toEqual(original.hooks.SessionStart[0]);
    expect(after.hooks.SessionStart[1]).toEqual({ matcher: "startup", hooks: [{ type: "command", command: "shareskill sync --hook claude-code", timeout: 10 }] });

    const r2 = await cli(ctx, "hooks", "install", "--client", "claude-code", "--json");
    expect(r2.json.changes[0].status).toBe("unchanged");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(after);

    const r3 = await cli(ctx, "hooks", "uninstall", "--client", "claude-code", "--json");
    expect(r3.json.changes[0].status).toBe("removed");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(original);
    expect((await cli(ctx, "hooks", "uninstall", "--client", "claude-code", "--json")).json.changes[0].status).toBe("absent");
  });

  it("claude-code: creates settings.json when missing; refuses invalid JSON", async () => {
    const ctx = await makeCtx();
    const r = await cli(ctx, "hooks", "install", "--client", "claude-code");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("created file with hooks.SessionStart entry");
    const file = join(ctx.home, ".claude/settings.json");
    await writeFile(file, "{ // comments are not JSON\n}");
    const bad = await cli(ctx, "hooks", "install", "--client", "claude-code", "--json");
    expect(bad.code).toBe(1);
    expect(bad.json.changes[0].detail).toContain("not valid JSON");
    expect(await readFile(file, "utf8")).toBe("{ // comments are not JSON\n}");
  });

  it("codex: writes $CODEX_HOME/hooks.json in the {hooks:{SessionStart:[…]}} shape", async () => {
    const ctx = await makeCtx({ envExtra: {} });
    ctx.env.CODEX_HOME = join(ctx.home, "cx");
    await mkdir(ctx.env.CODEX_HOME, { recursive: true });
    await writeFile(join(ctx.env.CODEX_HOME, "hooks.json"), JSON.stringify({ description: "mine", hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } }));
    const r = await cli(ctx, "hooks", "install", "--client", "codex", "--json");
    expect(r.json.changes[0]).toMatchObject({ status: "added" });
    expect(r.json.changes[0].note).toContain("/hooks");
    const data = JSON.parse(await readFile(join(ctx.env.CODEX_HOME, "hooks.json"), "utf8"));
    expect(Object.keys(data)).toEqual(["description", "hooks"]);
    expect(data.hooks.Stop).toHaveLength(1);
    expect(data.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: "command", command: "shareskill sync --hook codex" });
    expect((await cli(ctx, "hooks", "install", "--client", "codex", "--json")).json.changes[0].status).toBe("unchanged");
  });

  it("opencode + pi: owned plugin files, idempotent, never overwrite foreign files", async () => {
    const ctx = await makeCtx();
    const r = await cli(ctx, "hooks", "install", "--client", "opencode", "--client", "pi", "--json");
    expect(r.json.changes.map((c: { status: string }) => c.status)).toEqual(["added", "added"]);
    const plugin = join(ctx.home, ".config/opencode/plugins/shareskill-sync.js");
    const ext = join(ctx.home, ".pi/agent/extensions/shareskill-sync.ts");
    expect(await readFile(plugin, "utf8")).toContain('"session.created"');
    expect(await readFile(ext, "utf8")).toContain('pi.on("session_start"');
    // the generated plugin is valid JS
    const mod = await import(plugin);
    expect(typeof mod.ShareskillSync).toBe("function");
    const again = await cli(ctx, "hooks", "install", "--client", "opencode", "--client", "pi", "--json");
    expect(again.json.changes.map((c: { status: string }) => c.status)).toEqual(["unchanged", "unchanged"]);
    const un = await cli(ctx, "hooks", "uninstall", "--client", "opencode", "--client", "pi", "--json");
    expect(un.json.changes.map((c: { status: string }) => c.status)).toEqual(["removed", "removed"]);
    expect(await pathExists(plugin)).toBe(false);

    await writeFile(ext, "// my own extension\n");
    const conflict = await cli(ctx, "hooks", "install", "--client", "pi", "--json");
    expect(conflict.code).toBe(1);
    expect(await readFile(ext, "utf8")).toBe("// my own extension\n");
    expect((await cli(ctx, "hooks", "uninstall", "--client", "pi", "--json")).json.changes[0].detail).toContain("left alone");
  });

  it("uses node + script path when shareskill is not on PATH", async () => {
    const ctx = await makeCtx({ scriptPath: "/opt/shareskill/dist/shareskill.mjs" });
    await cli(ctx, "hooks", "install", "--client", "claude-code");
    const data = JSON.parse(await readFile(join(ctx.home, ".claude/settings.json"), "utf8"));
    expect(data.hooks.SessionStart[0].hooks[0].command).toBe(`${process.execPath} /opt/shareskill/dist/shareskill.mjs sync --hook claude-code`);
  });
});
