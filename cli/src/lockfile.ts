import { readFile, rm, open, stat, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { z } from "zod";
import type { Ctx } from "./context.ts";
import { CliError } from "./errors.ts";
import { ensurePrivateDir, readJsonFile, writeJsonFile } from "./fsutil.ts";
import { lockfilePath, lockMutexPath, skillshareHome } from "./paths.ts";

export const InstallRecordSchema = z.looseObject({
  client: z.string(),
  scope: z.enum(["user", "project"]),
  /** Absolute path of the installed skill directory (`…/skills/<local-name>`). */
  path: z.string(),
});
export type InstallRecord = z.infer<typeof InstallRecordSchema>;

export const LockedSkillSchema = z.looseObject({
  version: z.number().int().positive(),
  sha256: z.string(),
  autoUpdate: z.boolean().default(false),
  installs: z.array(InstallRecordSchema).default([]),
  installedAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type LockedSkill = z.infer<typeof LockedSkillSchema>;

export const LockfileSchema = z.looseObject({
  lockfileVersion: z.literal(1).default(1),
  skills: z.record(z.string(), LockedSkillSchema).default({}),
});
export type Lockfile = z.infer<typeof LockfileSchema>;

export function emptyLockfile(): Lockfile {
  return { lockfileVersion: 1, skills: {} };
}

export async function readLockfile(ctx: Ctx): Promise<Lockfile> {
  const path = lockfilePath(ctx);
  let raw: unknown;
  try {
    raw = await readJsonFile(path);
  } catch (error) {
    throw new CliError("lockfile_invalid", `Could not parse ${path}: ${(error as Error).message}`, {
      hint: "Fix the JSON by hand (or move the file away to start over; installed copies stay on disk).",
    });
  }
  if (raw === undefined) return emptyLockfile();
  const parsed = LockfileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError("lockfile_invalid", `${path} does not look like a skillshare lockfile.`, {
      hint: "Fix it by hand, or move it away to start over (installed copies stay on disk).",
    });
  }
  return parsed.data;
}

export async function writeLockfile(ctx: Ctx, lock: Lockfile): Promise<void> {
  await ensurePrivateDir(skillshareHome(ctx));
  const sorted: Lockfile = { ...lock, lockfileVersion: 1, skills: Object.fromEntries(Object.entries(lock.skills).sort(([a], [b]) => a.localeCompare(b))) };
  await writeJsonFile(lockfilePath(ctx), sorted, 0o600);
}

// ---------------------------------------------------------------------------
// Cross-process mutex: `<lockfile>.lock`, created with O_EXCL. Stale when the
// owning PID (on this host) is gone, or when it hasn't been touched for
// STALE_MS (the holder refreshes the mtime while it works).
// ---------------------------------------------------------------------------

const STALE_MS = 5 * 60_000;

interface MutexInfo {
  pid: number;
  host: string;
  created_at: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isStale(path: string, now: number): Promise<boolean> {
  try {
    const [text, st] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    if (now - st.mtimeMs > STALE_MS) return true;
    let info: Partial<MutexInfo> = {};
    try {
      info = JSON.parse(text) as Partial<MutexInfo>;
    } catch {
      // Half-written by a crashed process: only stale once old enough.
      return now - st.mtimeMs > 10_000;
    }
    if (info.host === hostname() && typeof info.pid === "number" && !pidAlive(info.pid)) return true;
    return false;
  } catch {
    return false; // vanished in between: just retry
  }
}

export interface LockOptions {
  /** How long to wait for another process (ms). Default 30s. 0 = fail immediately. */
  waitMs?: number;
}

/** Acquire the lockfile mutex; returns a release function. Throws `lock_busy` on timeout. */
export async function acquireLock(ctx: Ctx, opts: LockOptions = {}): Promise<() => Promise<void>> {
  await ensurePrivateDir(skillshareHome(ctx));
  const path = lockMutexPath(ctx);
  const waitMs = opts.waitMs ?? 30_000;
  const started = Date.now();
  let announced = false;
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      const info: MutexInfo = { pid: process.pid, host: hostname(), created_at: new Date().toISOString() };
      await handle.writeFile(JSON.stringify(info));
      await handle.close();
      const heartbeat = setInterval(() => {
        const t = new Date();
        utimes(path, t, t).catch(() => {});
      }, 30_000);
      heartbeat.unref();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        await rm(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (await isStale(path, Date.now())) {
      await rm(path, { force: true });
      continue;
    }
    if (Date.now() - started >= waitMs) {
      throw new CliError("lock_busy", "Another skillshare process is modifying installed skills.", {
        hint: `Wait for it to finish and retry. If none is running, delete ${path}.`,
      });
    }
    if (!announced && waitMs > 2_000) {
      announced = true;
      ctx.stderr("Waiting for another skillshare process to finish…\n");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Run `fn` with the lockfile locked; `fn` receives the current lockfile and may call `save`. */
export async function withLockfile<T>(
  ctx: Ctx,
  fn: (lock: Lockfile, save: () => Promise<void>) => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const release = await acquireLock(ctx, opts);
  try {
    const lock = await readLockfile(ctx);
    return await fn(lock, () => writeLockfile(ctx, lock));
  } finally {
    await release();
  }
}
