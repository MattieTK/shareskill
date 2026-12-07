import { readFile, rm } from "node:fs/promises";
import type { ResolvedClient } from "./clients/index.ts";
import { which } from "./clients/index.ts";
import type { Ctx } from "./context.ts";
import { CliError } from "./errors.ts";
import { atomicWriteFile, pathExists } from "./fsutil.ts";

/**
 * Session-start wiring for `skillshare sync`, per client. Every change is
 * idempotent, touches only entries/files skillshare owns, and preserves the
 * rest of the user's settings.
 */

export type HookStatus = "added" | "updated" | "unchanged" | "removed" | "absent" | "unsupported";

export interface HookChange {
  client: string;
  status: HookStatus;
  file?: string;
  detail: string;
  note?: string;
}

/** Marker identifying our hook commands: `… sync --hook <client>`. */
const OUR_COMMAND = /\bsync --hook\b/;
const FILE_MARKER = "skillshare:managed-hook";

export interface HookInvocation {
  /** Program and args (for plugin files that exec without a shell). */
  program: string;
  args: string[];
  /** Shell command line (for settings-file hooks). */
  shell: string;
}

const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** `skillshare sync --hook <client>`, or `node /path/to/skillshare.mjs …` when `skillshare` isn't on PATH. */
export async function hookInvocation(ctx: Ctx, client: string): Promise<HookInvocation> {
  const args = ["sync", "--hook", client];
  const onPath = await which(ctx, "skillshare");
  if (onPath || !ctx.scriptPath || !/\.(m?js|cjs)$/.test(ctx.scriptPath)) {
    return { program: "skillshare", args, shell: ["skillshare", ...args].join(" ") };
  }
  const program = process.execPath;
  const full = [ctx.scriptPath, ...args];
  return { program, args: full, shell: [program, ...full].map(shellQuote).join(" ") };
}

// ---------------------------------------------------------------------------
// JSON settings files: Claude Code settings.json and Codex hooks.json share
// the shape {hooks: {SessionStart: [{matcher?, hooks: [{type, command, timeout}]}]}}.
// ---------------------------------------------------------------------------

interface HookHandler {
  type?: string;
  command?: string;
  timeout?: number;
  [k: string]: unknown;
}
interface MatcherGroup {
  matcher?: string;
  hooks?: HookHandler[];
  [k: string]: unknown;
}

async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CliError("hook_settings_invalid", `${file} is not valid JSON; not modifying it.`, { hint: "Fix the file (or add the hook by hand: see `skillshare hooks --help`)." });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("hook_settings_invalid", `${file} is not a JSON object; not modifying it.`);
  }
  return value as Record<string, unknown>;
}

function sessionStartGroups(settings: Record<string, unknown>, file: string, create: boolean): MatcherGroup[] | undefined {
  let hooks = settings.hooks;
  if (hooks === undefined) {
    if (!create) return undefined;
    hooks = settings.hooks = {};
  }
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new CliError("hook_settings_invalid", `"hooks" in ${file} is not an object; not modifying it.`);
  }
  const h = hooks as Record<string, unknown>;
  if (h.SessionStart === undefined) {
    if (!create) return undefined;
    h.SessionStart = [];
  }
  if (!Array.isArray(h.SessionStart)) throw new CliError("hook_settings_invalid", `"hooks.SessionStart" in ${file} is not an array; not modifying it.`);
  return h.SessionStart as MatcherGroup[];
}

async function installJsonHook(client: string, file: string, command: string, matcher: string | undefined, timeout: number): Promise<HookChange> {
  const existing = await readJsonObject(file);
  const settings = existing ?? {};
  const groups = sessionStartGroups(settings, file, true)!;
  const ours = groups.flatMap((g) => (Array.isArray(g.hooks) ? g.hooks : [])).filter((h) => typeof h.command === "string" && OUR_COMMAND.test(h.command));
  if (ours.length > 0) {
    if (ours.every((h) => h.command === command)) return { client, status: "unchanged", file, detail: `SessionStart hook already present in ${file}` };
    for (const h of ours) h.command = command;
    await atomicWriteFile(file, `${JSON.stringify(settings, null, 2)}\n`);
    return { client, status: "updated", file, detail: `updated the skillshare SessionStart hook command in ${file} to: ${command}` };
  }
  const group: MatcherGroup = { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout }] };
  groups.push(group);
  await atomicWriteFile(file, `${JSON.stringify(settings, null, 2)}\n`);
  return {
    client,
    status: "added",
    file,
    detail: `${existing ? "added" : "created file with"} hooks.SessionStart entry ${JSON.stringify(group)} in ${file}`,
  };
}

async function uninstallJsonHook(client: string, file: string): Promise<HookChange> {
  const settings = await readJsonObject(file);
  const groups = settings ? sessionStartGroups(settings, file, false) : undefined;
  if (!settings || !groups) return { client, status: "absent", file, detail: `no skillshare hook in ${file}` };
  let removed = 0;
  const kept: MatcherGroup[] = [];
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) {
      kept.push(g);
      continue;
    }
    const before = g.hooks.length;
    g.hooks = g.hooks.filter((h) => !(typeof h.command === "string" && OUR_COMMAND.test(h.command)));
    removed += before - g.hooks.length;
    if (g.hooks.length > 0 || before === 0) kept.push(g);
  }
  if (removed === 0) return { client, status: "absent", file, detail: `no skillshare hook in ${file}` };
  const hooks = settings.hooks as Record<string, unknown>;
  if (kept.length > 0) hooks.SessionStart = kept;
  else delete hooks.SessionStart;
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  await atomicWriteFile(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { client, status: "removed", file, detail: `removed ${removed === 1 ? "the skillshare SessionStart hook" : `${removed} skillshare SessionStart hooks`} from ${file}` };
}

// ---------------------------------------------------------------------------
// Plugin/extension files we own entirely (OpenCode plugin, Pi extension).
// ---------------------------------------------------------------------------

export function opencodePluginSource(inv: HookInvocation): string {
  return `// ${FILE_MARKER}: written by \`skillshare hooks install\`; remove with \`skillshare hooks uninstall --client opencode\`.
// Runs \`skillshare sync\` once when OpenCode starts a session (OpenCode V1 plugin API).
import { execFile } from "node:child_process";

const PROGRAM = ${JSON.stringify(inv.program)};
const ARGS = ${JSON.stringify(inv.args)};

export const SkillshareSync = async () => {
  let ran = false;
  return {
    event: async ({ event }) => {
      if (ran || event?.type !== "session.created") return;
      ran = true;
      await new Promise((resolve) => {
        try {
          execFile(PROGRAM, ARGS, { timeout: 10000 }, () => resolve());
        } catch {
          resolve();
        }
      });
    },
  };
};
`;
}

export function piExtensionSource(inv: HookInvocation): string {
  return `// ${FILE_MARKER}: written by \`skillshare hooks install\`; remove with \`skillshare hooks uninstall --client pi\`.
// Runs \`skillshare sync\` when Pi starts a new session.
const PROGRAM = ${JSON.stringify(inv.program)};
const ARGS: string[] = ${JSON.stringify(inv.args)};

export default function skillshareSync(pi: any) {
  pi.on("session_start", async (event: any, ctx: any) => {
    if (event?.reason && event.reason !== "startup") return;
    try {
      const result = await pi.exec(PROGRAM, ARGS, { timeout: 10000 });
      const line = String(result?.stdout ?? "").trim();
      if (line) ctx?.ui?.notify?.(line, "info");
    } catch {
      // never break the session
    }
  });
}
`;
}

async function installFileHook(client: string, file: string, source: string): Promise<HookChange> {
  let current: string | undefined;
  try {
    current = await readFile(file, "utf8");
  } catch {
    current = undefined;
  }
  if (current !== undefined && !current.includes(FILE_MARKER)) {
    throw new CliError("hook_file_conflict", `${file} exists and was not written by skillshare; not touching it.`, { hint: "Move it away, or wire `skillshare sync` into it yourself." });
  }
  if (current === source) return { client, status: "unchanged", file, detail: `${file} already up to date` };
  await atomicWriteFile(file, source);
  return { client, status: current === undefined ? "added" : "updated", file, detail: `${current === undefined ? "created" : "rewrote"} ${file}` };
}

async function uninstallFileHook(client: string, file: string): Promise<HookChange> {
  if (!(await pathExists(file))) return { client, status: "absent", file, detail: `${file} does not exist` };
  const current = await readFile(file, "utf8");
  if (!current.includes(FILE_MARKER)) return { client, status: "absent", file, detail: `${file} was not written by skillshare; left alone` };
  await rm(file, { force: true });
  return { client, status: "removed", file, detail: `deleted ${file}` };
}

// ---------------------------------------------------------------------------

export async function installHook(ctx: Ctx, client: ResolvedClient): Promise<HookChange> {
  const hook = client.hook;
  const inv = await hookInvocation(ctx, client.id);
  let change: HookChange;
  switch (hook.kind) {
    case "claude-settings":
      change = await installJsonHook(client.id, hook.file, inv.shell, "startup", 10);
      break;
    case "codex-hooks-json":
      change = await installJsonHook(client.id, hook.file, inv.shell, "startup", 10);
      break;
    case "opencode-plugin":
      change = await installFileHook(client.id, hook.file, opencodePluginSource(inv));
      break;
    case "pi-extension":
      change = await installFileHook(client.id, hook.file, piExtensionSource(inv));
      break;
  }
  if (hook.note && change.status !== "unchanged") change.note = hook.note;
  return change;
}

export async function uninstallHook(_ctx: Ctx, client: ResolvedClient): Promise<HookChange> {
  const hook = client.hook;
  switch (hook.kind) {
    case "claude-settings":
    case "codex-hooks-json":
      return uninstallJsonHook(client.id, hook.file);
    case "opencode-plugin":
    case "pi-extension":
      return uninstallFileHook(client.id, hook.file);
  }
}

/** Whether our hook is currently installed (for `skillshare clients`). */
export async function hookInstalled(client: ResolvedClient): Promise<boolean> {
  const hook = client.hook;
  try {
    if (hook.kind === "claude-settings" || hook.kind === "codex-hooks-json") {
      const settings = await readJsonObject(hook.file);
      const groups = settings ? sessionStartGroups(settings, hook.file, false) : undefined;
      return (groups ?? []).some((g) => Array.isArray(g.hooks) && g.hooks.some((h) => typeof h.command === "string" && OUR_COMMAND.test(h.command)));
    }
    return (await readFile(hook.file, "utf8")).includes(FILE_MARKER);
  } catch {
    return false;
  }
}
