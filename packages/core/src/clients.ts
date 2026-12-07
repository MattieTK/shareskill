/**
 * Local agent clients skillshare can install into: where each one keeps and
 * reads skills. Paths only, no Node APIs, so both the CLI (real paths under a
 * real home) and the Worker (display paths like `~/.claude/skills` in
 * `setup_skillshare`) use the same table.
 *
 * Every path below was checked against the client's official docs or source
 * on 2026-12-07 (see the `source` comments and cli/README.md). ChatGPT is not
 * here: it has no local filesystem, the MCP `use_skill_in_chat` tool covers it.
 *
 * `userDir` / `projectDir` are where skillshare installs ("native" dir).
 * `userReads` / `projectReads` list the other directories the client loads
 * skills from, including other clients' directories; the CLI's installer uses
 * them to avoid installing the same skill twice for one client.
 */

export type LocalClientId = "claude-code" | "codex" | "opencode" | "pi";
export const LOCAL_CLIENT_IDS: readonly LocalClientId[] = ["claude-code", "codex", "opencode", "pi"];

/** What a path function needs: the home directory, the environment and a path joiner for the platform. */
export interface ClientPathContext {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  join(...parts: string[]): string;
}

export type HookSupport =
  | { kind: "claude-settings"; file: string; note?: string }
  | { kind: "codex-hooks-json"; file: string; note?: string }
  | { kind: "opencode-plugin"; file: string; note?: string }
  | { kind: "pi-extension"; file: string; note?: string };

export interface ClientPaths {
  id: LocalClientId;
  displayName: string;
  /** Executables whose presence on PATH means the client is installed. */
  binaries: string[];
  /** The client's config directory (presence = installed). */
  configDir(p: ClientPathContext): string;
  /** Native user-scope skills directory. */
  userDir(p: ClientPathContext): string;
  /** Native project-scope skills directory, relative to the project root ("/"-separated). */
  projectDir: string;
  /** Other user-scope directories the client also reads skills from. */
  userReads(p: ClientPathContext): string[];
  /** Other project-scope directories (relative) the client also reads. */
  projectReads(p: ClientPathContext): string[];
  /** Skill directory names the client reserves. */
  reservedNames: string[];
  hook(p: ClientPathContext): HookSupport;
  /** Documentation sources (shown by `skillshare clients --json`). */
  sources: string[];
}

const xdgConfig = (p: ClientPathContext) => p.env.XDG_CONFIG_HOME || p.join(p.home, ".config");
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
const claudeDir = (p: ClientPathContext) => p.env.CLAUDE_CONFIG_DIR || p.join(p.home, ".claude");
const claudeCode: ClientPaths = {
  id: "claude-code",
  displayName: "Claude Code",
  binaries: ["claude"],
  configDir: claudeDir,
  userDir: (p) => p.join(claudeDir(p), "skills"),
  projectDir: ".claude/skills",
  userReads: () => [],
  projectReads: () => [],
  reservedNames: ["synced"],
  hook: (p) => ({ kind: "claude-settings", file: p.join(claudeDir(p), "settings.json") }),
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
const codexHome = (p: ClientPathContext) => p.env.CODEX_HOME || p.join(p.home, ".codex");
const codex: ClientPaths = {
  id: "codex",
  displayName: "Codex CLI",
  binaries: ["codex"],
  configDir: codexHome,
  userDir: (p) => p.join(p.home, ".agents", "skills"),
  projectDir: ".agents/skills",
  userReads: (p) => [p.join(codexHome(p), "skills")],
  projectReads: () => [".codex/skills"],
  reservedNames: [],
  hook: (p) => ({
    kind: "codex-hooks-json",
    file: p.join(codexHome(p), "hooks.json"),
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
const opencodeDir = (p: ClientPathContext) => p.join(xdgConfig(p), "opencode");
const opencodeExternal = (p: ClientPathContext) => {
  const external = !truthy(p.env.OPENCODE_DISABLE_EXTERNAL_SKILLS);
  const claude = external && !truthy(p.env.OPENCODE_DISABLE_CLAUDE_CODE) && !truthy(p.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS);
  return { external, claude };
};
const opencode: ClientPaths = {
  id: "opencode",
  displayName: "OpenCode",
  binaries: ["opencode"],
  configDir: opencodeDir,
  userDir: (p) => p.join(opencodeDir(p), "skills"),
  projectDir: ".opencode/skills",
  userReads: (p) => {
    const { external, claude } = opencodeExternal(p);
    return [...(claude ? [p.join(claudeDir(p), "skills")] : []), ...(external ? [p.join(p.home, ".agents", "skills")] : [])];
  },
  projectReads: (p) => {
    const { external, claude } = opencodeExternal(p);
    return [...(claude ? [".claude/skills"] : []), ...(external ? [".agents/skills"] : [])];
  },
  reservedNames: [],
  hook: (p) => ({
    kind: "opencode-plugin",
    file: p.join(opencodeDir(p), "plugins", "skillshare-sync.js"),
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
const piDir = (p: ClientPathContext) => p.env.PI_CODING_AGENT_DIR || p.join(p.home, ".pi", "agent");
const pi: ClientPaths = {
  id: "pi",
  displayName: "Pi",
  binaries: ["pi"],
  configDir: piDir,
  userDir: (p) => p.join(piDir(p), "skills"),
  projectDir: ".pi/skills",
  userReads: (p) => [p.join(p.home, ".agents", "skills")],
  projectReads: () => [".agents/skills"],
  reservedNames: [],
  hook: (p) => ({ kind: "pi-extension", file: p.join(piDir(p), "extensions", "skillshare-sync.ts") }),
  sources: [
    "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md",
    "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md",
    "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/configuration.md",
  ],
};

/** In install-planning order: earlier clients' directories are reused by later ones. */
export const CLIENT_PATHS: readonly ClientPaths[] = [claudeCode, codex, opencode, pi];

export function clientPaths(id: string): ClientPaths | undefined {
  return CLIENT_PATHS.find((c) => c.id === id);
}

/** Joins with "/" and collapses duplicate slashes (for display paths; the CLI passes node:path's `join`). */
export function posixJoin(...parts: string[]): string {
  return parts.filter((part) => part !== "").join("/").replace(/\/{2,}/g, "/");
}

/** Display context: `~` for home, no environment overrides, "/" separators. */
export const DISPLAY_PATH_CONTEXT: ClientPathContext = { home: "~", env: {}, join: posixJoin };

/**
 * The cross-client user skills folder (`~/.agents/skills`): Codex's native
 * folder, also read by OpenCode and Pi (see the table above).
 */
export const GENERIC_USER_SKILLS_DIR = posixJoin("~", ".agents", "skills");

/** A client's default folders as display paths (`~/…`), for instructions shown to people and agents. */
export function clientDisplayPaths(client: ClientPaths): { userDir: string; userReads: string[]; projectDir: string; projectReads: string[] } {
  return {
    userDir: client.userDir(DISPLAY_PATH_CONTEXT),
    userReads: client.userReads(DISPLAY_PATH_CONTEXT),
    projectDir: client.projectDir,
    projectReads: client.projectReads(DISPLAY_PATH_CONTEXT),
  };
}
