import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveConfig } from "../src/config.ts";
import { readSkillDir } from "../src/publish.ts";
import { type FakeServer, loggedInConfig, startFakeServer } from "./fake-server.ts";
import { cli, FAKE_SECRET, makeCtx, writeSkill } from "./helpers.ts";

let server: FakeServer;
beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(() => server.close());

async function setup() {
  const ctx = await makeCtx();
  await saveConfig(ctx, loggedInConfig(server));
  return ctx;
}

describe("publish", () => {
  it("reads the folder, skipping .git, node_modules, .DS_Store and the marker", async () => {
    const ctx = await makeCtx();
    const dir = await writeSkill(ctx.cwd, "reader", { "scripts/run.sh": "#!/bin/sh\necho hi\n", ".git/HEAD": "x", "node_modules/a/index.js": "x", ".DS_Store": "x", ".shareskill.json": "{}" });
    const { chmod } = await import("node:fs/promises");
    await chmod(join(dir, "scripts/run.sh"), 0o755);
    const { files, skipped } = await readSkillDir(dir);
    expect(files.map((f) => [f.path, f.executable]).sort()).toEqual([
      ["SKILL.md", false],
      ["scripts/run.sh", true],
    ]);
    expect(skipped.sort()).toEqual([".DS_Store", ".git", ".shareskill.json", "node_modules"]);
  });

  it("publishes a clean skill: upload, PUT, finalize", async () => {
    const ctx = await setup();
    const dir = await writeSkill(ctx.cwd, "clean-skill");
    const r = await cli(ctx, "publish", dir, "--changelog", "first", "--json");
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.json.skill.id).toBe("@jane/clean-skill");
    expect(r.json.version.version).toBe(1);
    const paths = server.state.requests.map((q) => `${q.method} ${q.path.replace(/[0-9a-f]{16}|up_[0-9a-f]+/g, "*")}`);
    expect(paths).toEqual(expect.arrayContaining(["POST /api/v1/uploads", "PUT /b/ul/*", "POST /api/v1/uploads/*/finalize"]));
    const put = server.state.requests.find((q) => q.method === "PUT");
    expect(put?.auth).toBeUndefined(); // signed URL, no bearer token
  });

  it("blocks on local validation errors", async () => {
    const ctx = await setup();
    const dir = join(ctx.cwd, "wrong-dir");
    await mkdir(dir);
    await writeFile(join(dir, "SKILL.md"), "---\nname: other-name\ndescription: Something long enough to pass.\n---\nbody\n");
    const r = await cli(ctx, "publish", dir, "--json");
    expect(r.code).toBe(5);
    expect(r.json.error.code).toBe("validation_failed");
    expect(r.json.error.details.errors.map((e: { code: string }) => e.code)).toContain("name_mismatch");
  });

  it("findings: lists them redacted, explains --ack, then publishes after confirmation", async () => {
    const ctx = await setup();
    const dir = await writeSkill(ctx.cwd, "leaky", { "config.md": `token: ${FAKE_SECRET}\n` });
    const before = server.state.requests.length;
    const r = await cli(ctx, "publish", dir);
    expect(r.code).toBe(5);
    const all = r.stdout + r.stderr;
    expect(all).not.toContain(FAKE_SECRET);
    expect(all).not.toContain(FAKE_SECRET.slice(4, 20));
    expect(all).toContain("config.md:1");
    const id = /id: ([0-9a-f]{12})/.exec(all)?.[1];
    expect(id).toBeDefined();
    expect(r.stderr).toContain(`--ack ${id}`);
    expect(server.state.requests.length).toBe(before); // nothing uploaded

    const j = await cli(ctx, "publish", dir, "--json");
    expect(j.json.error.details.findings[0]).toMatchObject({ id, path: "config.md", line: 1 });
    expect(JSON.stringify(j.json)).not.toContain(FAKE_SECRET);

    server.state.confirmAfterPolls = 1;
    const ok = await cli(ctx, "publish", dir, "--ack", id!, "--json");
    expect(ok.code, ok.stdout + ok.stderr).toBe(0);
    expect(ok.json.skill.id).toBe("@jane/leaky");
    expect(ctx.opened.at(-1)).toContain("/confirm/");
    const finals = server.state.requests.filter((q) => q.path.endsWith("/finalize"));
    expect(finals.at(-2)!.body).toMatchObject({ acknowledge_findings: [id] });
    expect(finals.at(-1)!.body.confirmation_id).toMatch(/^conf_/);
  });

  it("retries same-origin signed bundle PUT with Bearer token when edge auth returns 401", async () => {
    const ctx = await setup();
    const dir = await writeSkill(ctx.cwd, "edge-auth-skill");
    server.state.requireAuthOnBundles = true;
    try {
      const before = server.state.requests.length;
      const r = await cli(ctx, "publish", dir, "--json");
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.json.skill.id).toBe("@jane/edge-auth-skill");
      const puts = server.state.requests.slice(before).filter((q) => q.method === "PUT");
      expect(puts).toHaveLength(2);
      expect(puts[0]?.auth).toBeUndefined();
      expect(puts[1]?.auth).toMatch(/^Bearer at_/);
    } finally {
      server.state.requireAuthOnBundles = false;
    }
  });

  it("dry run validates without a server", async () => {
    const ctx = await makeCtx();
    const dir = await writeSkill(ctx.cwd, "dry");
    const r = await cli(ctx, "publish", dir, "--dry-run", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, dry_run: true, name: "dry" });
  });
});
