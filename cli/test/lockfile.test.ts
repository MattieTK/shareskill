import { readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/config.ts";
import { acquireLock, readLockfile, withLockfile, writeLockfile } from "../src/lockfile.ts";
import { configPath, lockfilePath, lockMutexPath, skillshareHome } from "../src/paths.ts";
import { makeCtx } from "./helpers.ts";

describe("lockfile", () => {
  it("is empty when missing and round-trips", async () => {
    const ctx = await makeCtx();
    expect(await readLockfile(ctx)).toEqual({ lockfileVersion: 1, skills: {} });
    await writeLockfile(ctx, {
      lockfileVersion: 1,
      skills: { "@jane/b": { version: 2, sha256: "a".repeat(64), autoUpdate: true, installs: [{ client: "codex", scope: "user", path: "/x/b" }] }, "@jane/a": { version: 1, sha256: "b".repeat(64), autoUpdate: false, installs: [] } },
    });
    const back = await readLockfile(ctx);
    expect(Object.keys(back.skills)).toEqual(["@jane/a", "@jane/b"]);
    expect(back.skills["@jane/b"]).toMatchObject({ version: 2, autoUpdate: true, installs: [{ client: "codex", scope: "user", path: "/x/b" }] });
    expect((await stat(lockfilePath(ctx))).mode & 0o777).toBe(0o600);
    expect((await stat(skillshareHome(ctx))).mode & 0o777).toBe(0o700);
  });

  it("matches the §10 shape on disk", async () => {
    const ctx = await makeCtx();
    await writeLockfile(ctx, { lockfileVersion: 1, skills: { "@jane/a": { version: 1, sha256: "b".repeat(64), autoUpdate: false, installs: [{ client: "pi", scope: "project", path: "/p/.pi/skills/a" }] } } });
    const raw = JSON.parse(await readFile(lockfilePath(ctx), "utf8"));
    expect(raw.skills["@jane/a"]).toEqual({ version: 1, sha256: "b".repeat(64), autoUpdate: false, installs: [{ client: "pi", scope: "project", path: "/p/.pi/skills/a" }] });
  });

  it("reports a corrupt lockfile clearly", async () => {
    const ctx = await makeCtx();
    await writeLockfile(ctx, { lockfileVersion: 1, skills: {} });
    await writeFile(lockfilePath(ctx), "{nope");
    await expect(readLockfile(ctx)).rejects.toMatchObject({ code: "lockfile_invalid" });
  });

  it("mutex excludes a second holder and is released", async () => {
    const ctx = await makeCtx();
    const release = await acquireLock(ctx);
    await expect(acquireLock(ctx, { waitMs: 0 })).rejects.toMatchObject({ code: "lock_busy" });
    await release();
    const again = await acquireLock(ctx, { waitMs: 0 });
    await again();
  });

  it("breaks a stale lock left by a dead process", async () => {
    const ctx = await makeCtx();
    await writeLockfile(ctx, { lockfileVersion: 1, skills: {} });
    const { hostname } = await import("node:os");
    await writeFile(lockMutexPath(ctx), JSON.stringify({ pid: 999_999_999, host: hostname(), created_at: new Date().toISOString() }));
    const release = await acquireLock(ctx, { waitMs: 0 });
    await release();
  });

  it("serializes concurrent read-modify-write", async () => {
    const ctx = await makeCtx();
    const bump = () =>
      withLockfile(ctx, async (lock, save) => {
        const cur = lock.skills["@jane/x"]?.version ?? 0;
        await new Promise((r) => setTimeout(r, 5));
        lock.skills["@jane/x"] = { version: cur + 1, sha256: "c".repeat(64), autoUpdate: false, installs: [] };
        await save();
      });
    await Promise.all(Array.from({ length: 8 }, bump));
    expect((await readLockfile(ctx)).skills["@jane/x"]?.version).toBe(8);
  });
});

describe("config", () => {
  it("is written with mode 0600 atomically and preserves unknown keys", async () => {
    const ctx = await makeCtx();
    await saveConfig(ctx, { server: "https://s.example.com", extra: { keep: true } } as never);
    expect((await stat(configPath(ctx))).mode & 0o777).toBe(0o600);
    expect(await loadConfig(ctx)).toMatchObject({ server: "https://s.example.com", extra: { keep: true } });
  });
});
