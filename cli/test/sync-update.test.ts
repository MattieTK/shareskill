import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveConfig } from "../src/config.ts";
import { readLockfile } from "../src/lockfile.ts";
import { type FakeServer, loggedInConfig, startFakeServer } from "./fake-server.ts";
import { cli, makeCtx, skillMd } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
  for (const name of ["auto-one", "manual-one"]) {
    await server.addSkill(`@bob/${name}`, [{ path: "SKILL.md", data: enc(skillMd(name)) }, { path: "a.md", data: enc("v1") }], { visibility: "company" });
  }
});
afterAll(() => server.close());

describe("update + sync", () => {
  it("update --check lists, sync auto-updates opted-in skills and prints one line", async () => {
    const ctx = await makeCtx();
    await saveConfig(ctx, loggedInConfig(server));
    expect((await cli(ctx, "install", "@bob/auto-one", "--client", "pi")).code).toBe(0);
    expect((await cli(ctx, "install", "@bob/manual-one", "--client", "pi")).code).toBe(0);
    expect((await cli(ctx, "auto-update", "@bob/auto-one", "on")).code).toBe(0);

    // Nothing new yet: sync prints nothing.
    let r = await cli(ctx, "sync");
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });

    for (const name of ["auto-one", "manual-one"]) {
      await server.addSkill(`@bob/${name}`, [{ path: "SKILL.md", data: enc(skillMd(name)) }, { path: "a.md", data: enc("v2") }, { path: "b.md", data: enc("new") }], {
        changelog: "Second version",
        visibility: "company",
      });
    }
    r = await cli(ctx, "update", "--check", "--json");
    expect(r.code).toBe(0);
    expect(r.json.updates.map((u: { id: string; auto_update: boolean }) => [u.id, u.auto_update])).toEqual([
      ["@bob/auto-one", true],
      ["@bob/manual-one", false],
    ]);
    expect(r.json.updates[0].diff).toEqual({ added: ["b.md"], removed: [], modified: ["a.md"] });
    const human = await cli(ctx, "update", "--check");
    expect(human.stdout).toContain("v1 → v2");
    expect(human.stdout).toContain("Second version");
    expect(human.stdout).toContain("+1 added, ~1 modified");

    r = await cli(ctx, "sync");
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.stdout).toBe("shareskill: updated @bob/auto-one to v2; 1 update available (run `shareskill update --check`)\n");
    expect(await readFile(join(ctx.home, ".pi/agent/skills/auto-one/a.md"), "utf8")).toBe("v2");
    expect(await readFile(join(ctx.home, ".pi/agent/skills/manual-one/a.md"), "utf8")).toBe("v1");
    const lock = await readLockfile(ctx);
    expect(lock.skills["@bob/auto-one"]!.version).toBe(2);
    expect(lock.skills["@bob/manual-one"]!.version).toBe(1);

    // Claude Code hook output is JSON with reloadSkills when something was updated.
    await server.addSkill("@bob/auto-one", [{ path: "SKILL.md", data: enc(skillMd("auto-one")) }, { path: "a.md", data: enc("v3") }], { visibility: "company" });
    r = await cli(ctx, "sync", "--hook", "claude-code");
    const hookOut = JSON.parse(r.stdout);
    expect(hookOut.hookSpecificOutput).toMatchObject({ hookEventName: "SessionStart", reloadSkills: true });
    expect(hookOut.hookSpecificOutput.additionalContext).toContain("@bob/auto-one to v3");

    // Explicit update applies the manual one.
    r = await cli(ctx, "update", "@bob/manual-one", "--yes", "--json");
    expect(r.code, r.stdout).toBe(0);
    expect(r.json.updated[0]).toMatchObject({ id: "@bob/manual-one", from: 1, to: 2 });
    expect(await readFile(join(ctx.home, ".pi/agent/skills/manual-one/a.md"), "utf8")).toBe("v2");
  });

  it("sync is silent and exits 0 when offline", async () => {
    const ctx = await makeCtx();
    const dead = await startFakeServer();
    await saveConfig(ctx, loggedInConfig(dead));
    const { writeLockfile } = await import("../src/lockfile.ts");
    await writeLockfile(ctx, { lockfileVersion: 1, skills: { "@bob/x": { version: 1, sha256: "a".repeat(64), autoUpdate: true, installs: [] } } });
    await dead.close();
    const started = Date.now();
    const r = await cli(ctx, "sync");
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(Date.now() - started).toBeLessThan(3_500);
    const j = await cli(ctx, "sync", "--json");
    expect(j.code).toBe(0);
    expect(j.json.skipped).toBe("network");
  });

  it("sync never fails: not logged in, bad flags, corrupt lockfile", async () => {
    const ctx = await makeCtx();
    expect(await cli(ctx, "sync")).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await cli(ctx, "sync", "--bogus")).toMatchObject({ code: 0, stdout: "", stderr: "" });
    await saveConfig(ctx, loggedInConfig(server));
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(ctx.env.SHARESKILL_HOME!, { recursive: true });
    await writeFile(join(ctx.env.SHARESKILL_HOME!, "shareskill.lock.json"), "{broken");
    expect(await cli(ctx, "sync")).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });

  it("sync times out after ~3s against a hanging server", async () => {
    const { createServer } = await import("node:http");
    const hang = createServer(() => {});
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    const port = (hang.address() as { port: number }).port;
    const ctx = await makeCtx();
    await saveConfig(ctx, { server: `http://127.0.0.1:${port}`, auth: { server: `http://127.0.0.1:${port}`, client_id: "c", access_token: "t" } });
    const { writeLockfile } = await import("../src/lockfile.ts");
    await writeLockfile(ctx, { lockfileVersion: 1, skills: { "@bob/x": { version: 1, sha256: "a".repeat(64), autoUpdate: false, installs: [] } } });
    const started = Date.now();
    const r = await cli(ctx, "sync");
    const took = Date.now() - started;
    hang.closeAllConnections();
    hang.close();
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(took).toBeGreaterThanOrEqual(2_900);
    expect(took).toBeLessThan(4_500);
  });
});
