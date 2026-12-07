import { fillPlaceholders, sha256Hex } from "@skillshare/core";
import { resolve } from "node:path";
// The single source of the skillshare skill (docs/SPEC.md §15), bundled as text at build time.
import selfSkillSource from "../../../skills/skillshare/SKILL.md";
import { chooseClients, parseClientList, planTargets, projectRoot, type PlannedTarget, type ResolvedClient, type Scope } from "../clients/index.ts";
import { loadConfig } from "../config.ts";
import { confirmPrompt, type Ctx } from "../context.ts";
import { CliError, EXIT } from "../errors.ts";
import { removeTree } from "../fsutil.ts";
import {
  checkLocalName,
  conflictError,
  describeFlags,
  inspectTarget,
  installToTargets,
  type Marker,
  placeStaged,
  readMarker,
  removeInstalled,
  stageSkill,
} from "../install.ts";
import { readLockfile, withLockfile } from "../lockfile.ts";
import type { Output } from "../output.ts";
import { VERSION } from "../version.ts";
import { api, bool, type Cmd, config, int, list, skillIdArg, str } from "./common.ts";

export function tildify(ctx: Ctx, p: string): string {
  return p === ctx.home || p.startsWith(`${ctx.home}/`) ? `~${p.slice(ctx.home.length)}` : p;
}

function checkReserved(targets: PlannedTarget[], localName: string): void {
  for (const t of targets) {
    if (t.client.def.reservedNames.includes(localName)) {
      throw new CliError("reserved_name", `"${localName}" is a reserved skill folder name in ${t.client.displayName}.`, {
        exitCode: EXIT.CONFLICT,
        hint: `Use --as <other-name>.`,
      });
    }
  }
}

function describePlan(ctx: Ctx, out: Output, targets: PlannedTarget[]): void {
  for (const t of targets) {
    out.progress(`  ${t.client.id.padEnd(12)} ${tildify(ctx, t.path)}${t.sharedWith ? `  (shared with ${t.sharedWith}; ${t.client.displayName} reads that folder)` : ""}`);
  }
}

async function resolveTargets(c: Cmd, localName: string, existing: { client: string; path: string }[]): Promise<{ scope: Scope; root: string; clients: ResolvedClient[]; targets: PlannedTarget[] }> {
  const cfg = await loadConfig(c.ctx);
  const clients = await chooseClients(c.ctx, cfg, { clients: list(c.values, "client"), allDetected: bool(c.values, "all-detected") });
  const scope: Scope = bool(c.values, "project") ? "project" : "user";
  const root = scope === "project" ? await projectRoot(c.ctx) : c.ctx.cwd;
  const targets = planTargets(clients, scope, root, localName, existing);
  checkReserved(targets, localName);
  return { scope, root, clients, targets };
}

export async function install(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const localName = str(c.values, "as") ?? id.name;
  checkLocalName(localName);
  const client = await api(c);
  const yes = bool(c.values, "yes");
  const result = await withLockfile(c.ctx, async (lock, save) => {
    const existing = lock.skills[id.id]?.installs ?? [];
    const { scope, root, targets } = await resolveTargets(c, localName, existing);
    if (scope === "project") c.out.progress(`Project root: ${root}`);
    c.out.progress(`Installing ${id.id} for:`);
    describePlan(c.ctx, c.out, targets);
    const outcome = await installToTargets(c.ctx, client, c.out, lock, {
      id: id.id,
      version: int(c.values, "version"),
      targets: targets.map((t) => ({ client: t.client.id, scope, path: t.path })),
      autoUpdate: bool(c.values, "auto-update") ? true : undefined,
      async beforeWrite(fetched, flags) {
        const lines = describeFlags(flags);
        c.out.progress(`Version v${fetched.download.version}, ${fetched.files.length} files, sha256 ${fetched.download.sha256.slice(0, 12)}… verified.`);
        if (lines.length === 0) return;
        c.out.progress("Flags:");
        for (const l of lines) c.out.progress(`  ! ${l}`);
        if (flags.executables.length > 0 && !yes && c.ctx.interactive) {
          if (!(await confirmPrompt(c.ctx, "This skill contains executable files. Install it?", false))) {
            throw new CliError("aborted", "Install cancelled; nothing was changed.");
          }
        }
      },
    });
    await save();
    return { outcome, autoUpdate: lock.skills[id.id]?.autoUpdate ?? false };
  });
  const { outcome } = result;
  c.out.line(`Installed ${outcome.id} v${outcome.version} into ${outcome.installed.length === 1 ? "1 location" : `${new Set(outcome.installed.map((i) => i.path)).size} location(s)`}.`);
  c.out.line(result.autoUpdate ? "Auto-update is on for this skill." : `Updates: \`skillshare update --check\` (or \`skillshare auto-update ${outcome.id} on\`).`);
  c.out.line("Start a new agent session (or reload skills) to pick it up.");
  c.out.data({ ...outcome, auto_update: result.autoUpdate });
}

export async function uninstall(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const only = parseClientList(list(c.values, "client"));
  const projectOnly = bool(c.values, "project");
  const result = await withLockfile(c.ctx, async (lock, save) => {
    const entry = lock.skills[id.id];
    if (!entry) {
      throw new CliError("not_installed", `${id.id} is not installed (according to the skillshare lockfile).`, { hint: "`skillshare list` shows installed skills." });
    }
    const matches = (r: { client: string; scope: string }) => (!only || only.includes(r.client as never)) && (!projectOnly || r.scope === "project");
    const removing = entry.installs.filter(matches);
    const remaining = entry.installs.filter((r) => !matches(r));
    if (removing.length === 0) throw new CliError("not_installed", `${id.id} is not installed for the selected client(s).`, { hint: "`skillshare list` shows where it is installed." });
    const results: { client: string; path: string; status: string }[] = [];
    for (const r of removing) {
      const sharedBy = remaining.find((x) => resolve(x.path) === resolve(r.path));
      if (sharedBy) {
        results.push({ client: r.client, path: r.path, status: `kept (still used by ${sharedBy.client})` });
        continue;
      }
      if (results.some((x) => resolve(x.path) === resolve(r.path))) {
        results.push({ client: r.client, path: r.path, status: "removed" });
        continue;
      }
      const status = await removeInstalled(r.path, id.id);
      if (status === "not-ours") c.out.warn(`${r.path} no longer carries this skill's ${".skillshare.json"} marker; left it alone.`);
      results.push({ client: r.client, path: r.path, status: status === "not-ours" ? "left alone (not installed by skillshare)" : status === "missing" ? "already gone" : "removed" });
    }
    if (remaining.length > 0) entry.installs = remaining;
    else delete lock.skills[id.id];
    await save();
    return results;
  });
  for (const r of result) c.out.line(`${r.client.padEnd(12)} ${tildify(c.ctx, r.path)}  ${r.status}`);
  c.out.data({ id: id.id, results: result });
}

export async function listInstalled(c: Cmd): Promise<void> {
  const lock = await readLockfile(c.ctx);
  const rows: { id: string; version: number; auto_update: boolean; installs: { client: string; scope: string; path: string; status: string }[] }[] = [];
  for (const [id, entry] of Object.entries(lock.skills)) {
    const installs = [];
    for (const r of entry.installs) {
      const marker = await readMarker(r.path);
      const state = await inspectTarget(r.path, id);
      const status = state.state === "absent" ? "missing" : state.state !== "ours" ? "replaced (not ours any more)" : marker && marker.version !== entry.version ? `v${marker.version} on disk` : "ok";
      installs.push({ ...r, status });
    }
    rows.push({ id, version: entry.version, auto_update: entry.autoUpdate, installs });
  }
  c.out.data({ skills: rows });
  if (rows.length === 0) {
    c.out.line("No skills installed with skillshare yet. Try `skillshare search`.");
    return;
  }
  for (const r of rows) {
    c.out.line(`${r.id}  v${r.version}${r.auto_update ? "  [auto-update]" : ""}`);
    for (const i of r.installs) c.out.line(`  ${i.client.padEnd(12)} ${i.scope.padEnd(7)} ${tildify(c.ctx, i.path)}${i.status !== "ok" ? `  (${i.status})` : ""}`);
  }
}

export const SELF_SKILL_ID = "builtin:skillshare";

/**
 * The bundled skillshare skill with its `{{ORIGIN}}`/`{{MCP_URL}}`/`{{HOST}}`
 * placeholders filled for `server` (same filler as the Worker).
 */
export function selfSkillMarkdown(server: string): string {
  return fillPlaceholders(selfSkillSource, server);
}

/**
 * Installs the bundled `skillshare` skill (teaches agents to use skillshare
 * over MCP and through this CLI). The skill names the server, so one must be
 * known: from `--server`, `SKILLSHARE_SERVER`, or the one you logged in to.
 */
export async function installSelfSkill(c: Cmd): Promise<void> {
  const localName = str(c.values, "as") ?? "skillshare";
  checkLocalName(localName);
  const cfg = await config(c); // validates config early
  if (!cfg.server) {
    throw new CliError("no_server", "The skillshare skill names your skillshare server, and none is configured.", {
      exitCode: EXIT.AUTH,
      hint: "Run `skillshare login --server https://<your skillshare server>` first, or pass `--server <url>`.",
    });
  }
  const { targets, scope } = await resolveTargets(c, localName, []);
  const data = new TextEncoder().encode(selfSkillMarkdown(cfg.server));
  const marker: Marker = { id: SELF_SKILL_ID, version: 0, sha256: await sha256Hex(data), installed_at: new Date(c.ctx.now()).toISOString() };
  if (localName !== "skillshare") marker.local_name = localName;
  const paths = [...new Set(targets.map((t) => t.path))];
  for (const p of paths) {
    const state = await inspectTarget(p, SELF_SKILL_ID);
    if (state.state === "other-skill" || state.state === "unmanaged") throw conflictError(p, state, "@skillshare/skillshare");
  }
  const staged = await stageSkill(c.ctx, [{ path: "SKILL.md", data, executable: false }], localName, { ...marker, version: 0 }, "skillshare");
  try {
    for (const p of paths) await placeStaged(staged, p, SELF_SKILL_ID);
  } finally {
    await removeTree(staged);
  }
  c.out.line(`Installed the skillshare skill (CLI ${VERSION}, server ${cfg.server}) for:`);
  describePlanLines(c, targets);
  c.out.line("Start a new agent session (or reload skills) to pick it up.");
  c.out.data({ server: cfg.server, installed: targets.map((t) => ({ client: t.client.id, scope, path: t.path, shared_with: t.sharedWith })) });
}

function describePlanLines(c: Cmd, targets: PlannedTarget[]): void {
  for (const t of targets) c.out.line(`  ${t.client.id.padEnd(12)} ${tildify(c.ctx, t.path)}${t.sharedWith ? `  (shared with ${t.sharedWith})` : ""}`);
}

