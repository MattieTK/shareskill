import { CLIENT_PATHS, clientDisplayPaths, clientPaths, GENERIC_USER_SKILLS_DIR, posixJoin, type ClientPaths, type LocalClientId } from "@skillshare/core";
import { z } from "zod";
import { builtinSkillEntry } from "../../skills.ts";
import { SKILLSHARE_SKILL_NAME, skillshareSkillFile } from "../../../services/skillshare-skill.ts";
import { defineTool } from "../../tool.ts";

/**
 * `setup_skillshare` (docs/SPEC.md §15 "The skillshare skill", way 2): the
 * filled skillshare SKILL.md plus where to save it for the asking agent's
 * client. Folders come from the client table in @skillshare/core, the same
 * one the CLI installs with. Read-only: nothing is written or recorded.
 *
 * The skill is our own content (not a colleague's), so it is not wrapped in
 * the "untrusted skill content" delimiters other tools use.
 */

export const SETUP_CLIENTS = ["claude-code", "codex", "opencode", "pi", "other"] as const;
export type SetupClient = (typeof SETUP_CLIENTS)[number];

/** Skills over MCP (SEP-2640) support per local client, as in docs/SPEC.md §13. */
const SKILLS_OVER_MCP: Record<LocalClientId, string | null> = {
	"claude-code": "Claude Code supports skills over MCP (beta)",
	opencode: "OpenCode supports skills over MCP behind an experimental flag",
	codex: null,
	pi: null,
};

/** Building the CLI from the skillshare source (cli/README.md "Install"); there is no published package. */
const CLI_INSTALL = ["pnpm install && pnpm --filter @skillshare/cli build   # in a checkout of the skillshare source; Node >= 20.3", "npm i -g ./cli   # puts `skillshare` on PATH"];

export interface SetupTarget {
	client: LocalClientId;
	client_name: string;
	/** The folder to create (user scope), e.g. `~/.claude/skills/skillshare`. */
	folder: string;
	/** The file to write, e.g. `~/.claude/skills/skillshare/SKILL.md`. */
	path: string;
	/** The same file for one project only, relative to the project root. */
	project_path: string;
	/** Every client that loads skills from this folder (from the client table). */
	read_by: LocalClientId[];
}

/** Clients whose default user-scope skill folders include `dir` (display paths). */
function readersOf(dir: string): LocalClientId[] {
	return CLIENT_PATHS.filter((client) => {
		const paths = clientDisplayPaths(client);
		return paths.userDir === dir || paths.userReads.includes(dir);
	}).map((client) => client.id);
}

function targetFor(client: ClientPaths): SetupTarget {
	const paths = clientDisplayPaths(client);
	const folder = posixJoin(paths.userDir, SKILLSHARE_SKILL_NAME);
	return {
		client: client.id,
		client_name: client.displayName,
		folder,
		path: posixJoin(folder, "SKILL.md"),
		project_path: posixJoin(paths.projectDir, SKILLSHARE_SKILL_NAME, "SKILL.md"),
		read_by: readersOf(paths.userDir),
	};
}

export async function setupSkillshare(origin: string, client: SetupClient) {
	const file = await skillshareSkillFile(origin);
	const entry = await builtinSkillEntry(origin);
	const local = client === "other" ? undefined : clientPaths(client)!;
	const targets = local ? [targetFor(local)] : CLIENT_PATHS.map(targetFor);
	const genericFolder = posixJoin(GENERIC_USER_SKILLS_DIR, SKILLSHARE_SKILL_NAME);
	const generic = { folder: genericFolder, path: posixJoin(genericFolder, "SKILL.md"), read_by: readersOf(GENERIC_USER_SKILLS_DIR) };
	const support = local ? SKILLS_OVER_MCP[local.id] : null;
	const skillsOverMcp = local
		? support
			? `${support}: it already offers this skill natively from this server (${entry.uri}), so saving the file is optional there.`
			: `${local.displayName} does not load skills over MCP yet, so save the file to get the skill.`
		: `Clients that support skills over MCP (Claude Code, claude.ai, OpenCode with its experimental flag) already offer this skill natively from this server (${entry.uri}); saving the file is optional there.`;
	const reload = `Start a new session (or reload skills) in ${local ? local.displayName : "your agent"} so it picks the skill up.`;
	return {
		client,
		skill: { name: SKILLSHARE_SKILL_NAME, uri: entry.uri, sha256: file.sha256, size: file.size, content: file.text },
		save_to: targets,
		...(local ? {} : { generic }),
		skills_over_mcp: skillsOverMcp,
		cli: {
			guide: `${new URL(origin).origin}/`,
			install: CLI_INSTALL,
			login: `skillshare login --server ${new URL(origin).origin}`,
			command: "skillshare install-self-skill",
			note: "`skillshare install-self-skill` writes this skill, filled in for this server, into every agent client detected on the machine (or the ones given with --client).",
		},
		reload,
	};
}

function textOf(result: Awaited<ReturnType<typeof setupSkillshare>>): string {
	const lines: string[] = [];
	const [only] = result.save_to;
	if (result.client !== "other" && only) {
		lines.push(`The skillshare skill for ${only.client_name}.`, "");
		lines.push(`Save the SKILL.md below, exactly as given, to ${only.path} (create the folder ${only.folder} first).`);
		lines.push(`For one project only, use ${only.project_path} in the project instead.`);
		if (only.read_by.length > 1) lines.push(`That folder is also read by: ${only.read_by.filter((id) => id !== only.client).join(", ")}.`);
	} else {
		lines.push("The skillshare skill. Save the SKILL.md below, exactly as given, into your agent's skills folder:");
		for (const target of result.save_to) lines.push(`- ${target.client_name}: ${target.path}`);
		if (result.generic) lines.push(`- Other agents that follow the shared convention: ${result.generic.path} (read by ${result.generic.read_by.join(", ")})`);
	}
	lines.push("", result.skills_over_mcp, "");
	lines.push(`With the skillshare CLI instead: ${result.cli.note}`);
	lines.push(`Install the CLI (the Get started page, ${result.cli.guide}, has the details):`, ...result.cli.install.map((line) => `  ${line}`), `  ${result.cli.login}`, `  ${result.cli.command}`, "");
	lines.push(result.reload, "");
	lines.push(`----- begin SKILL.md (sha256 ${result.skill.sha256}, ${result.skill.size} bytes) -----`);
	lines.push(result.skill.content.replace(/\n$/, ""));
	lines.push("----- end SKILL.md -----");
	return lines.join("\n");
}

export const setupSkillshareTool = defineTool({
	name: "setup_skillshare",
	description: "Get the skillshare skill and setup steps for this agent.",
	inputSchema: {
		client: z.enum(SETUP_CLIENTS).optional().describe("The agent client you are running in. Default: other (lists every folder)"),
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler({ client }, ctx) {
		const result = await setupSkillshare(ctx.origin, client ?? "other");
		return { structuredContent: result, content: [{ type: "text", text: textOf(result) }] };
	},
});
