import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { Config } from "../config.ts";
import type { Ctx } from "../context.ts";
import { CliError, usageError } from "../errors.ts";
import { expandHome } from "../paths.ts";
import { CLIENT_DEFS, clientDef, type ClientDef, type HookSupport, type LocalClientId } from "./registry.ts";

export { CLIENT_DEFS, LOCAL_CLIENT_IDS, clientDef, type LocalClientId } from "./registry.ts";

export type Scope = "user" | "project";

export interface ResolvedClient {
  id: LocalClientId;
  displayName: string;
  def: ClientDef;
  configDir: string;
  /** Native user-scope install dir (after overrides). */
  userDir: string;
  /** Native project-scope install dir, relative to the project root (after overrides). */
  projectDir: string;
  /** Every user-scope dir the client reads (native first). */
  userReads: string[];
  /** Every project-scope dir it reads, relative (native first). */
  projectReads: string[];
  overridden: { userDir?: "env" | "config"; projectDir?: "env" | "config" };
  disabled: boolean;
  detected: boolean;
  /** Why it counts as detected, e.g. `binary /usr/local/bin/claude`. */
  detectedBy: string[];
  hook: HookSupport;
}

/** `claude-code` → `SHARESKILL_CLAUDE_CODE_USER_DIR`. */
export function overrideEnvName(id: string, which: "USER" | "PROJECT"): string {
  return `SHARESKILL_${id.toUpperCase().replace(/-/g, "_")}_${which}_DIR`;
}

export async function which(ctx: Ctx, binary: string): Promise<string | undefined> {
  const dirs = (ctx.env.PATH ?? ctx.env.Path ?? "").split(delimiter).filter(Boolean);
  const exts = ctx.platform === "win32" ? ["", ...(ctx.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, binary + ext);
      try {
        const st = await stat(candidate);
        if (!st.isFile()) continue;
        if (ctx.platform !== "win32") await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function absolutize(ctx: Ctx, p: string): string {
  const expanded = expandHome(ctx, p);
  return isAbsolute(expanded) ? expanded : resolve(ctx.cwd, expanded);
}

export async function resolveClient(ctx: Ctx, config: Config, def: ClientDef): Promise<ResolvedClient> {
  const override = config.clients?.[def.id] ?? {};
  const overridden: ResolvedClient["overridden"] = {};

  let userDir = def.userDir(ctx);
  const envUser = ctx.env[overrideEnvName(def.id, "USER")];
  if (envUser) {
    userDir = absolutize(ctx, envUser);
    overridden.userDir = "env";
  } else if (override.userDir) {
    userDir = absolutize(ctx, override.userDir);
    overridden.userDir = "config";
  }

  let projectDir = def.projectDir;
  const envProject = ctx.env[overrideEnvName(def.id, "PROJECT")];
  if (envProject) {
    projectDir = envProject;
    overridden.projectDir = "env";
  } else if (override.projectDir) {
    projectDir = override.projectDir;
    overridden.projectDir = "config";
  }

  const configDir = def.configDir(ctx);
  const detectedBy: string[] = [];
  for (const bin of def.binaries) {
    const found = await which(ctx, bin);
    if (found) detectedBy.push(`binary ${found}`);
  }
  if (await dirExists(configDir)) detectedBy.push(`config dir ${configDir}`);
  const disabled = override.disabled === true;

  return {
    id: def.id,
    displayName: def.displayName,
    def,
    configDir,
    userDir,
    projectDir,
    userReads: unique([userDir, def.userDir(ctx), ...def.userReads(ctx)]),
    projectReads: unique([projectDir, def.projectDir, ...def.projectReads(ctx)]),
    overridden,
    disabled,
    detected: !disabled && detectedBy.length > 0,
    detectedBy,
    hook: def.hook(ctx),
  };
}

export async function resolveClients(ctx: Ctx, config: Config): Promise<ResolvedClient[]> {
  return Promise.all(CLIENT_DEFS.map((def) => resolveClient(ctx, config, def)));
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** Project root for `--project`: the nearest ancestor of cwd containing `.git`, else cwd. */
export async function projectRoot(ctx: Ctx): Promise<string> {
  let dir = resolve(ctx.cwd);
  for (;;) {
    try {
      await stat(join(dir, ".git"));
      return dir;
    } catch {
      // not here
    }
    const parent = dirname(dir);
    if (parent === dir) return resolve(ctx.cwd);
    dir = parent;
  }
}

export function skillsDirFor(client: ResolvedClient, scope: Scope, root: string): string {
  return scope === "user" ? client.userDir : resolve(root, client.projectDir);
}

export function readsFor(client: ResolvedClient, scope: Scope, root: string): string[] {
  return scope === "user" ? client.userReads : client.projectReads.map((r) => resolve(root, r));
}

/** Parses `--client` values (repeatable and/or comma-separated). `all` = every local client. */
export function parseClientList(values: string[] | undefined): LocalClientId[] | undefined {
  if (!values || values.length === 0) return undefined;
  const ids = values.flatMap((v) => v.split(",")).map((v) => v.trim().toLowerCase()).filter(Boolean);
  const out: LocalClientId[] = [];
  for (const raw of ids) {
    const id = raw === "claude" ? "claude-code" : raw === "open-code" ? "opencode" : raw;
    if (id === "all") return CLIENT_DEFS.map((c) => c.id);
    if (id === "chatgpt") {
      throw usageError("ChatGPT has no local filesystem, so there is nothing to install.", "In ChatGPT, use the shareskill MCP connector's `use_skill_in_chat` tool instead.");
    }
    const def = clientDef(id);
    if (!def) throw usageError(`Unknown client "${raw}".`, `Known clients: ${CLIENT_DEFS.map((c) => c.id).join(", ")}.`);
    if (!out.includes(def.id)) out.push(def.id);
  }
  return out;
}

/**
 * Picks target clients: explicit `--client`s, else config `defaultClients`,
 * else detected clients (asking which ones when the terminal is interactive).
 */
export async function chooseClients(
  ctx: Ctx,
  config: Config,
  opts: { clients?: string[]; allDetected?: boolean },
): Promise<ResolvedClient[]> {
  const all = await resolveClients(ctx, config);
  const explicit = parseClientList(opts.clients);
  if (explicit) {
    const chosen = all.filter((c) => explicit.includes(c.id));
    const disabled = chosen.filter((c) => c.disabled);
    if (disabled.length > 0) {
      throw new CliError("client_disabled", `Client ${disabled.map((c) => c.id).join(", ")} is disabled in ${"~/.shareskill/config.json"}.`);
    }
    return chosen;
  }
  if (!opts.allDetected && config.defaultClients && config.defaultClients.length > 0) {
    const ids = parseClientList(config.defaultClients) ?? [];
    return all.filter((c) => ids.includes(c.id) && !c.disabled);
  }
  const detected = all.filter((c) => c.detected);
  if (detected.length === 0) {
    throw new CliError("no_clients", "No supported agent clients were detected on this machine.", {
      hint: `Pass --client (${all.map((c) => c.id).join(", ")}). Run \`shareskill clients\` to see where each one is looked for.`,
    });
  }
  if (opts.allDetected || !ctx.interactive || detected.length === 1) return detected;
  const answer = (
    await ctx.prompt(`Install for which clients? Detected: ${detected.map((c) => c.id).join(", ")}\n[Enter = all detected, or a comma-separated list] `)
  ).trim();
  if (!answer) return detected;
  const ids = parseClientList([answer]) ?? [];
  return all.filter((c) => ids.includes(c.id));
}

export interface PlannedTarget {
  client: ResolvedClient;
  /** Skills directory to install into. */
  skillsDir: string;
  /** Absolute path of `<skillsDir>/<localName>`. */
  path: string;
  /** Set when this client is served by a copy installed for another client (no second copy). */
  sharedWith?: LocalClientId;
}

/**
 * Decides where each target client's copy goes. A client that already reads a
 * directory planned for (or already holding this skill for) another client
 * shares that copy instead of getting a duplicate — e.g. OpenCode reuses
 * ~/.claude/skills, Pi and OpenCode reuse Codex's ~/.agents/skills.
 */
export function planTargets(
  clients: ResolvedClient[],
  scope: Scope,
  root: string,
  localName: string,
  existing: { client: string; path: string }[] = [],
): PlannedTarget[] {
  const ordered = CLIENT_DEFS.map((d) => clients.find((c) => c.id === d.id)).filter((c): c is ResolvedClient => c !== undefined);
  const planned: PlannedTarget[] = [];
  const existingDirs = existing.filter((e) => basename(e.path) === localName).map((e) => ({ client: e.client, dir: dirname(e.path) }));
  for (const client of ordered) {
    const native = skillsDirFor(client, scope, root);
    const reads = new Set(readsFor(client, scope, root).map((p) => resolve(p)));
    const own = existingDirs.find((e) => e.client === client.id && reads.has(resolve(e.dir)));
    const fromPlan = planned.find((p) => reads.has(resolve(p.skillsDir)));
    const fromExisting = existingDirs.find((e) => e.client !== client.id && reads.has(resolve(e.dir)));
    let skillsDir = native;
    let sharedWith: LocalClientId | undefined;
    if (own) skillsDir = own.dir;
    else if (fromPlan) {
      skillsDir = fromPlan.skillsDir;
      sharedWith = fromPlan.sharedWith ?? fromPlan.client.id;
    } else if (fromExisting) {
      skillsDir = fromExisting.dir;
      sharedWith = fromExisting.client as LocalClientId;
    }
    const target: PlannedTarget = { client, skillsDir, path: join(skillsDir, localName) };
    if (sharedWith && resolve(skillsDir) !== resolve(native)) target.sharedWith = sharedWith;
    planned.push(target);
  }
  return planned;
}
