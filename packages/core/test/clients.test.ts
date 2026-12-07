import { describe, expect, it } from "vitest";
import {
  CLIENT_PATHS,
  clientDisplayPaths,
  clientPaths,
  DISPLAY_PATH_CONTEXT,
  fillPlaceholders,
  GENERIC_USER_SKILLS_DIR,
  LOCAL_CLIENT_IDS,
  posixJoin,
  unfilledPlaceholders,
} from "../src/index.ts";

describe("client table", () => {
  it("has one entry per local client, in install-planning order", () => {
    expect(CLIENT_PATHS.map((c) => c.id)).toEqual([...LOCAL_CLIENT_IDS]);
    expect(clientPaths("pi")?.displayName).toBe("Pi");
    expect(clientPaths("chatgpt")).toBeUndefined();
  });

  it("gives the documented default folders as display paths", () => {
    const byId = Object.fromEntries(CLIENT_PATHS.map((c) => [c.id, clientDisplayPaths(c)]));
    expect(byId).toEqual({
      "claude-code": { userDir: "~/.claude/skills", userReads: [], projectDir: ".claude/skills", projectReads: [] },
      codex: { userDir: "~/.agents/skills", userReads: ["~/.codex/skills"], projectDir: ".agents/skills", projectReads: [".codex/skills"] },
      opencode: {
        userDir: "~/.config/opencode/skills",
        userReads: ["~/.claude/skills", "~/.agents/skills"],
        projectDir: ".opencode/skills",
        projectReads: [".claude/skills", ".agents/skills"],
      },
      pi: { userDir: "~/.pi/agent/skills", userReads: ["~/.agents/skills"], projectDir: ".pi/skills", projectReads: [".agents/skills"] },
    });
    expect(clientPaths("claude-code")!.hook(DISPLAY_PATH_CONTEXT)).toEqual({ kind: "claude-settings", file: "~/.claude/settings.json" });
  });

  it("~/.agents/skills is read by Codex, OpenCode and Pi", () => {
    expect(GENERIC_USER_SKILLS_DIR).toBe("~/.agents/skills");
    const readers = CLIENT_PATHS.filter((c) => {
      const p = clientDisplayPaths(c);
      return p.userDir === GENERIC_USER_SKILLS_DIR || p.userReads.includes(GENERIC_USER_SKILLS_DIR);
    }).map((c) => c.id);
    expect(readers).toEqual(["codex", "opencode", "pi"]);
  });

  it("follows the clients' relocation env vars and OpenCode's opt-outs", () => {
    const p = { home: "/h", join: posixJoin, env: { CLAUDE_CONFIG_DIR: "/cc", CODEX_HOME: "/cx", XDG_CONFIG_HOME: "/xdg", PI_CODING_AGENT_DIR: "/pa" } };
    expect(clientPaths("claude-code")!.userDir(p)).toBe("/cc/skills");
    expect(clientPaths("codex")!.userDir(p)).toBe("/h/.agents/skills");
    expect(clientPaths("codex")!.userReads(p)).toEqual(["/cx/skills"]);
    expect(clientPaths("opencode")!.userDir(p)).toBe("/xdg/opencode/skills");
    expect(clientPaths("opencode")!.userReads(p)).toEqual(["/cc/skills", "/h/.agents/skills"]);
    expect(clientPaths("pi")!.userDir(p)).toBe("/pa/skills");
    const noClaude = { ...p, env: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" } };
    expect(clientPaths("opencode")!.userReads(noClaude)).toEqual(["/h/.agents/skills"]);
    const noExternal = { ...p, env: { OPENCODE_DISABLE_EXTERNAL_SKILLS: "true" } };
    expect(clientPaths("opencode")!.userReads(noExternal)).toEqual([]);
    expect(clientPaths("opencode")!.projectReads(noExternal)).toEqual([]);
  });

  it("posixJoin joins with single slashes", () => {
    expect(posixJoin("~", ".agents", "skills")).toBe("~/.agents/skills");
    expect(posixJoin("/a/", "/b", "", "c")).toBe("/a/b/c");
  });
});

describe("fillPlaceholders", () => {
  it("fills ORIGIN, MCP_URL and HOST from the origin of the URL", () => {
    const template = "Server {{ORIGIN}}, MCP {{MCP_URL}}, host {{HOST}}; again {{ORIGIN}}.";
    expect(fillPlaceholders(template, "https://skills.example.com/some/path/")).toBe(
      "Server https://skills.example.com, MCP https://skills.example.com/mcp, host skills.example.com; again https://skills.example.com.",
    );
    expect(fillPlaceholders("{{MCP_URL}}", "http://localhost:8787")).toBe("http://localhost:8787/mcp");
    expect(() => fillPlaceholders("x", "not a url")).toThrow(TypeError);
  });

  it("unfilledPlaceholders finds what's left", () => {
    expect(unfilledPlaceholders("{{ORIGIN}} {{OTHER}} {{ORIGIN}} {{lower}}")).toEqual(["{{ORIGIN}}", "{{OTHER}}"]);
    expect(unfilledPlaceholders(fillPlaceholders("{{ORIGIN}}{{MCP_URL}}{{HOST}}", "https://a.example"))).toEqual([]);
  });
});
