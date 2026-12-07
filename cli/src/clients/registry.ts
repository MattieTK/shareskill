import { join } from "node:path";
import type { Ctx } from "../context.ts";

/**
 * Local agent clients skillshare can install into.
 *
 * Every path below was checked against the client's official docs or source
 * on 2026-12-07 (see the `source` comments and cli/README.md). ChatGPT is not
 * here: it has no local filesystem, the MCP `use_skill_in_chat` tool covers it.
 *
 * `userDir` / `projectDir` are where skillshare installs ("native" dir).
 * `userReads` / `projectReads` list every directory the client loads skills
 * from, including other clients' directories; the installer uses them to
 * avoid installing the same skill twice for one client (see planInstall).
 */
export type LocalClientId = "claude-code" | "codex" | "opencode" | "pi";
export const LOCAL_CLIENT_IDS: readonly LocalClientId[] = ["claude-code", "codex", "opencode", "pi"];

export type HookSupport =
  | { kind: "claude-settings"; file: string; note?: string }
  | { kind: "codex-hooks-json"; file: string; note?: string }
  | { kind: "opencode-plugin"; file: string; note?: string }
  | { kind: "pi-extension"; file: string; note?: string };

export interface ClientDef {
  id: LocalClientId;
  displayName: string;
  /** Executables whose presence on PATH means the client is installed. */
  binaries: string[];
  /** The client's config directory (presence = installed). */
  configDir(ctx: Ctx): string;
  /** Native user-scope skills directory. */
  userDir(ctx: Ctx): string;
  /** Native project-scope skills directory, relative to the project root. */
  projectDir: string;
  /** Other user-scope directories the client also reads skills from. */
  userReads(ctx: Ctx): string[];
  /** Other project-scope directories (relative) the client also reads. */
  projectReads(ctx: Ctx): string[];
  /** Skill directory names the client reserves. */
  reservedNames: string[];
  hook(ctx: Ctx): HookSupport;
  /** Documentation sources (shown by `skillshare clients --json`). */
  sources: string[];
}

const xdgConfig = (ctx: Ctx) => ctx.env.XDG_CONFIG_HOME || join(ctx.home, ".config");
const truthy = (v: string | undefined) => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";

// -- Claude Code -------------------------------------------------------------
// source: https://code.claude.com/docs/en/skills (checked 2026-12-07)
//   personal: ~/.claude/skills/<name>/SKILL.md; project: .claude/skills (cwd and
//   parents up to the repo root). ~/.claude/skills/synced/ is reserved for
//   claude.ai-synced skills. Does not read .agents/skills.
// source: https://code.claude.com/docs/en/env-vars (checked 2026-12-07)
//   CLAUDE_CONFIG_DIR relocates ~/.claude (skills under it is implied, not stated).
// source: https://code.claude.com/docs/en/hooks (checked 2026-12-07)
//   SessionStart hooks in settings.json; plain stdout is added to context;
//   JSON output may set hookSpecificOutput.reloadSkills.
const claudeDir = (ctx: Ctx) => ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, ".claude");
const claudeCode: ClientDef = {
  id: "claude-code",
  displayName: "Claude Code",
  binaries: ["claude"],
  configDir: claudeDir,
  userDir: (ctx) => join(claudeDir(ctx), "skills"),
  projectDir: ".claude/skills",
  userReads: () => [],
  projectReads: () => [],
  reservedNames: ["synced"],
  hook: (ctx) => ({ kind: "claude-settings", file: join(claudeDir(ctx), "settings.json") }),
  sources: ["https://code.claude.com/docs/en/skills", "https://code.claude.com/docs/en/hooks", "https://code.claude.com/docs/en/env-vars"],
};

// -- Codex CLI ---------------------------------------------------------------
// source: https://learn.chatgpt.com/docs/build-skills (formerly
//   developers.openai.com/codex/skills; checked 2026-12-07)
//   user: $HOME/.agents/skills (current); project: .agents/skills in every dir
//   from cwd up to the repo root. $CODEX_HOME/skills (~/.codex/skills) still
//   loads but is marked deprecated in codex-rs/ext/skills/src/host_roots.rs.
//   Does not read ~/.claude/skills.
// source: https://learn.chatgpt.com/docs/hooks + codex-rs/config/src/hook_config.rs (checked 2026-12-07)
//   $CODEX_HOME/hooks.json = {"hooks":{"SessionStart":[{matcher?, hooks:[{type:"command",command,timeout}]}]}}
//   Enabled by default; non-managed hooks must be trusted in /hooks before they run.
const codexHome = (ctx: Ctx) => ctx.env.CODEX_HOME || join(ctx.home, ".codex");
const codex: ClientDef = {
  id: "codex",
  displayName: "Codex CLI",
  binaries: ["codex"],
  configDir: codexHome,
  userDir: (ctx) => join(ctx.home, ".agents", "skills"),
  projectDir: ".agents/skills",
  userReads: (ctx) => [join(codexHome(ctx), "skills")],
  projectReads: () => [".codex/skills"],
  reservedNames: [],
  hook: (ctx) => ({
    kind: "codex-hooks-json",
    file: join(codexHome(ctx), "hooks.json"),
    note: "Codex runs new or changed hooks only after you trust them: open Codex and review them in /hooks.",
  }),
  sources: ["https://learn.chatgpt.com/docs/build-skills", "https://learn.chatgpt.com/docs/hooks", "https://github.com/openai/codex"],
};

// -- OpenCode (CLI + desktop) ------------------------------------------------
// source: https://opencode.ai/docs/skills/ and https://opencode.ai/v1/docs/skills/ (checked 2026-12-07)
//   user: ~/.config/opencode/skills (XDG_CONFIG_HOME respected, per
//   packages/util/src/global-roots.ts), plus compatibility dirs ~/.claude/skills
//   and ~/.agents/skills; project: .opencode/skills, .claude/skills, .agents/skills
//   (walks up from cwd).
// source: https://opencode.ai/v1/docs/cli/ (checked 2026-12-07)
//   OPENCODE_DISABLE_CLAUDE_CODE / OPENCODE_DISABLE_CLAUDE_CODE_SKILLS turn off
//   .claude skills; OPENCODE_DISABLE_EXTERNAL_SKILLS (V1) turns off .claude and .agents.
// source: https://opencode.ai/v1/docs/plugins/ (checked 2026-12-07)
//   plugins in ~/.config/opencode/plugins/*.js; `session.created` event.
//   NOT VERIFIED: V2 plugin loading of loose files, desktop app config location.
const opencodeDir = (ctx: Ctx) => join(xdgConfig(ctx), "opencode");
const opencode: ClientDef = {
  id: "opencode",
  displayName: "OpenCode",
  binaries: ["opencode"],
  configDir: opencodeDir,
  userDir: (ctx) => join(opencodeDir(ctx), "skills"),
  projectDir: ".opencode/skills",
  userReads: (ctx) => {
    const external = !truthy(ctx.env.OPENCODE_DISABLE_EXTERNAL_SKILLS);
    const claude = external && !truthy(ctx.env.OPENCODE_DISABLE_CLAUDE_CODE) && !truthy(ctx.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS);
    return [...(claude ? [join(claudeDir(ctx), "skills")] : []), ...(external ? [join(ctx.home, ".agents", "skills")] : [])];
  },
  projectReads: (ctx) => {
    const external = !truthy(ctx.env.OPENCODE_DISABLE_EXTERNAL_SKILLS);
    const claude = external && !truthy(ctx.env.OPENCODE_DISABLE_CLAUDE_CODE) && !truthy(ctx.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS);
    return [...(claude ? [".claude/skills"] : []), ...(external ? [".agents/skills"] : [])];
  },
  reservedNames: [],
  hook: (ctx) => ({
    kind: "opencode-plugin",
    file: join(opencodeDir(ctx), "plugins", "skillshare-sync.js"),
    note: "Written for the OpenCode V1 plugin API (current npm release). OpenCode V2 plugins use a different API and may not load it.",
  }),
  sources: ["https://opencode.ai/docs/skills/", "https://opencode.ai/v1/docs/skills/", "https://opencode.ai/v1/docs/plugins/", "https://opencode.ai/v1/docs/cli/"],
};

// -- Pi (earendil-works/pi, formerly badlogic/pi-mono) ------------------------
// source: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md
//   and docs/configuration.md (checked 2026-12-07)
//   user: ~/.pi/agent/skills (PI_CODING_AGENT_DIR relocates ~/.pi/agent) and
//   ~/.agents/skills; project: .pi/skills (cwd only, needs project trust) and
//   .agents/skills (cwd up to the repo root). Does not read ~/.claude/skills.
// source: .../docs/extensions.md (checked 2026-12-07)
//   extensions in ~/.pi/agent/extensions/*.ts; pi.on("session_start", …); pi.exec(cmd, args).
const piDir = (ctx: Ctx) => ctx.env.PI_CODING_AGENT_DIR || join(ctx.home, ".pi", "agent");
const pi: ClientDef = {
  id: "pi",
  displayName: "Pi",
  binaries: ["pi"],
  configDir: piDir,
  userDir: (ctx) => join(piDir(ctx), "skills"),
  projectDir: ".pi/skills",
  userReads: (ctx) => [join(ctx.home, ".agents", "skills")],
  projectReads: () => [".agents/skills"],
  reservedNames: [],
  hook: (ctx) => ({ kind: "pi-extension", file: join(piDir(ctx), "extensions", "skillshare-sync.ts") }),
  sources: [
    "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md",
    "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md",
    "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/configuration.md",
  ],
};

/** In install-planning order: earlier clients' directories are reused by later ones. */
export const CLIENT_DEFS: readonly ClientDef[] = [claudeCode, codex, opencode, pi];

export function clientDef(id: string): ClientDef | undefined {
  return CLIENT_DEFS.find((c) => c.id === id);
}
