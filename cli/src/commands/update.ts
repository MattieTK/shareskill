import { CheckUpdatesResponseSchema, type UpdateInfo } from "@skillshare/core/api";
import { Api } from "../api.ts";
import { loadConfig } from "../config.ts";
import { confirmPrompt, type Ctx } from "../context.ts";
import { CliError, EXIT, usageError } from "../errors.ts";
import { installToTargets } from "../install.ts";
import { acquireLock, type Lockfile, readLockfile, writeLockfile, withLockfile } from "../lockfile.ts";
import { Output, plural } from "../output.ts";
import { api, bool, type Cmd, skillIdArg, str } from "./common.ts";

async function checkUpdates(client: Api, lock: Lockfile, ids?: string[]): Promise<UpdateInfo[]> {
  const installed = Object.entries(lock.skills)
    .filter(([id]) => !ids || ids.includes(id))
    .map(([id, e]) => ({ id, version: e.version }));
  if (installed.length === 0) return [];
  const res = await client.request("POST", "/updates", { body: { installed }, schema: CheckUpdatesResponseSchema });
  return res.updates;
}

function describeUpdate(out: Output, u: UpdateInfo, autoUpdate: boolean): void {
  out.progress(`${u.id}  v${u.installed_version} → v${u.latest_version}${autoUpdate ? "  [auto-update]" : ""}`);
  for (const v of u.versions) {
    const log = v.changelog?.trim();
    out.progress(`  v${v.version} (${v.created_at.slice(0, 10)})${log ? `: ${log.split("\n").join("\n      ")}` : ""}`);
  }
  const { added, removed, modified } = u.diff;
  const parts = [added.length && `+${added.length} added`, modified.length && `~${modified.length} modified`, removed.length && `-${removed.length} removed`].filter(Boolean);
  out.progress(`  files: ${parts.length ? parts.join(", ") : "no file changes"}`);
  for (const f of added) out.progress(`    + ${f}`);
  for (const f of modified) out.progress(`    ~ ${f}`);
  for (const f of removed) out.progress(`    - ${f}`);
}

export async function update(c: Cmd): Promise<number> {
  const all = bool(c.values, "all");
  const check = bool(c.values, "check");
  const id = c.positionals[0] ? skillIdArg(c).id : undefined;
  if (id && all) throw usageError("Pass a skill id or --all, not both.");
  const client = await api(c);
  const lock = await readLockfile(c.ctx);
  if (id && !lock.skills[id]) throw new CliError("not_installed", `${id} is not installed.`, { hint: `Install it with \`skillshare install ${id}\`.` });
  const updates = await checkUpdates(client, lock, id ? [id] : undefined);

  if (check || (!id && !all)) {
    c.out.data({ updates: updates.map((u) => ({ ...u, auto_update: lock.skills[u.id]?.autoUpdate ?? false })) });
    if (updates.length === 0) {
      c.out.line(`All ${plural(Object.keys(lock.skills).length, "installed skill")} are up to date.`);
      return EXIT.OK;
    }
    for (const u of updates) describeUpdate(c.out, u, lock.skills[u.id]?.autoUpdate ?? false);
    c.out.line();
    c.out.line(`${plural(updates.length, "update")} available. Apply with \`skillshare update <id>\` or \`skillshare update --all\`.`);
    return EXIT.OK;
  }

  if (updates.length === 0) {
    c.out.line(id ? `${id} is up to date.` : "Everything is up to date.");
    c.out.data({ updated: [], failed: [] });
    return EXIT.OK;
  }
  for (const u of updates) describeUpdate(c.out, u, lock.skills[u.id]?.autoUpdate ?? false);
  if (!bool(c.values, "yes") && c.ctx.interactive && !(await confirmPrompt(c.ctx, `Apply ${plural(updates.length, "update")}?`, false))) {
    throw new CliError("aborted", "No updates applied.");
  }
  const failed: { id: string; error: { code: string; message: string } }[] = [];
  const applied = await withLockfile(c.ctx, async (current, save) => {
    const done: { id: string; from: number; to: number; paths: string[] }[] = [];
    for (const u of updates) {
      const entry = current.skills[u.id];
      if (!entry) continue;
      const from = entry.version;
      try {
        const outcome = await installToTargets(c.ctx, client, c.out, current, { id: u.id, version: u.latest_version, targets: [] });
        await save();
        done.push({ id: u.id, from, to: outcome.version, paths: outcome.installed.map((i) => i.path) });
        c.out.line(`Updated ${u.id} v${from} → v${outcome.version}.`);
      } catch (error) {
        if (updates.length === 1) throw error;
        failed.push({ id: u.id, error: error instanceof CliError ? { code: error.code, message: error.message } : { code: "internal", message: String(error) } });
        c.out.warn(`${u.id} not updated: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return done;
  });
  c.out.data({ updated: applied, failed });
  return failed.length > 0 ? EXIT.ERROR : EXIT.OK;
}

export async function autoUpdate(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const mode = c.positionals[1]?.toLowerCase();
  if (mode !== "on" && mode !== "off") throw usageError("Usage: skillshare auto-update <id> on|off");
  await withLockfile(c.ctx, async (lock, save) => {
    const entry = lock.skills[id.id];
    if (!entry) throw new CliError("not_installed", `${id.id} is not installed.`, { hint: "`skillshare list` shows installed skills." });
    entry.autoUpdate = mode === "on";
    await save();
  });
  c.out.line(mode === "on" ? `Auto-update on for ${id.id}: \`skillshare sync\` will apply new versions.` : `Auto-update off for ${id.id}.`);
  c.out.data({ id: id.id, auto_update: mode === "on" });
}

/** Overall budget for `sync` (network + applying auto-updates). */
export const SYNC_BUDGET_MS = 3_000;

const SILENT_CTX = (ctx: Ctx): Ctx => ({ ...ctx, stdout: () => {}, stderr: () => {}, interactive: false });

/**
 * For session-start hooks: never fails (always exit 0), at most one line of
 * output, gives up after 3s. Applies updates only to `autoUpdate` skills.
 */
export async function sync(c: Cmd): Promise<number> {
  const hook = str(c.values, "hook");
  const result: { updated: { id: string; version: number }[]; available: string[]; skipped?: string } = { updated: [], available: [] };
  try {
    const cfg = await loadConfig(c.ctx);
    if (!cfg.auth || !cfg.server) result.skipped = "not_logged_in";
    else {
      const lock = await readLockfile(c.ctx);
      if (Object.keys(lock.skills).length === 0) result.skipped = "nothing_installed";
      else {
        const deadline = AbortSignal.timeout(SYNC_BUDGET_MS);
        const silent = SILENT_CTX(c.ctx);
        const client = new Api(silent, cfg, { timeoutMs: SYNC_BUDGET_MS, signal: deadline });
        const updates = await checkUpdates(client, lock);
        const auto = updates.filter((u) => lock.skills[u.id]?.autoUpdate);
        result.available = updates.filter((u) => !lock.skills[u.id]?.autoUpdate).map((u) => u.id);
        if (auto.length > 0) {
          let release: (() => Promise<void>) | undefined;
          try {
            release = await acquireLock(silent, { waitMs: 0 });
          } catch {
            result.skipped = "busy";
          }
          if (release) {
            try {
              const current = await readLockfile(c.ctx);
              const out = new Output(silent, false);
              for (const u of auto) {
                if (deadline.aborted) break;
                try {
                  const outcome = await installToTargets(silent, client, out, current, { id: u.id, version: u.latest_version, targets: [] });
                  await writeLockfile(c.ctx, current);
                  result.updated.push({ id: u.id, version: outcome.version });
                } catch {
                  result.available.push(u.id);
                }
              }
            } finally {
              await release();
            }
          } else result.available.push(...auto.map((u) => u.id));
        }
      }
    }
  } catch (error) {
    result.skipped = error instanceof CliError ? error.code : "error";
  }

  if (c.out.json) {
    c.out.data(result);
    return EXIT.OK;
  }
  const parts: string[] = [];
  if (result.updated.length) parts.push(`updated ${result.updated.map((u) => `${u.id} to v${u.version}`).join(", ")}`);
  if (result.available.length) parts.push(`${plural(result.available.length, "update")} available (run \`skillshare update --check\`)`);
  if (parts.length === 0) return EXIT.OK;
  const line = `skillshare: ${parts.join("; ")}`;
  if (hook === "claude-code") {
    // JSON hook output: the line goes into context, and reloadSkills makes
    // skills updated by this hook visible in the session that is starting.
    c.ctx.stdout(
      `${JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: line, ...(result.updated.length ? { reloadSkills: true } : {}) },
      })}\n`,
    );
  } else c.ctx.stdout(`${line}\n`);
  return EXIT.OK;
}
