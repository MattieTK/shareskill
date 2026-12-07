/**
 * Per-client onboarding guides for the home page (docs/SPEC.md §15).
 *
 * Content contract shared by the page (rendering) and the guides (data).
 * Strings may contain these placeholders, substituted by `fillPlaceholders`:
 *   {{ORIGIN}}   the shareskill origin, e.g. https://shareskill.example.com
 *   {{MCP_URL}}  {{ORIGIN}}/mcp
 *   {{HOST}}     the hostname of {{ORIGIN}}
 * Every command, path and menu location must be verified against the
 * client's current documentation; list the pages used in `sources`.
 */

export type ClientId = "claude-code" | "claude-apps" | "codex" | "opencode" | "pi" | "chatgpt";

export interface GuideStep {
	title: string;
	/** Plain text (rendered escaped; no HTML). */
	body?: string;
	/** A command or file content to copy. */
	code?: string;
	codeLang?: "sh" | "json" | "toml" | "text";
	/** For file content: the path to put it in, e.g. "~/.codex/config.toml". */
	file?: string;
}

export interface ClientGuide {
	id: ClientId;
	/** Display name, e.g. "Claude Code". */
	name: string;
	/** One line under the name, e.g. "Anthropic's terminal coding agent". */
	tagline: string;
	kind: "terminal" | "desktop" | "web";
	/** Skills over MCP (SEP-2640) support in this client today. */
	skillsOverMcp: "yes" | "beta" | "experimental" | "no";
	/** Whether this client renders the MCP Apps control panel. */
	rendersPanel: boolean;
	/** Whether the shareskill CLI can install skills into this client's skills folder. */
	cliInstall: boolean;
	steps: GuideStep[];
	/** A prompt to type in the client to check everything works. */
	tryPrompt: string;
	notes?: string[];
	/** Documentation pages the steps were verified against. */
	sources: string[];
	/** ISO date the steps were last verified. */
	verifiedOn: string;
}

const TRY_PROMPT = "What skills have my colleagues shared with me on shareskill?";
const VERIFIED_ON = "2026-12-07";

export const clientGuides: ClientGuide[] = [
	{
		id: "claude-code",
		name: "Claude Code",
		tagline: "Anthropic's coding agent in the terminal, IDEs and the desktop app's Code tab",
		kind: "terminal",
		skillsOverMcp: "beta",
		rendersPanel: false,
		cliInstall: true,
		steps: [
			{
				title: "Add the shareskill MCP server",
				body: "Run this in your shell. `--scope user` makes shareskill available in every project.",
				code: "claude mcp add --transport http shareskill --scope user {{MCP_URL}}",
				codeLang: "sh",
			},
			{
				title: "Sign in",
				body: "Run this and finish signing in in the browser it opens. Or, inside a Claude Code session, run `/mcp`, select shareskill and follow the browser steps. On a machine without a browser, add `--no-browser` and open the printed link yourself.",
				code: "claude mcp login shareskill",
				codeLang: "sh",
			},
			{
				title: "Use your shared skills",
				body: "With Claude Code v2.1.331 or later, skills in your shareskill skill list show up as native skills named `shareskill:<skill>`. Type `/` or run `/skills` to see them, or just ask Claude. That includes `shareskill:shareskill`, which teaches Claude how to use shareskill itself.\n\nSkills over MCP is a public beta. It is on for Pro, Max and Ultra plans. On Team and Enterprise plans, your admin has to allow it (`disableDirectMcpSkills: false` in managed settings).",
			},
			{
				title: "Optional: install the CLI and the shareskill skill on disk",
				body: "To put skills in `~/.claude/skills` (to use them offline, or where skills over MCP isn't available), install the shareskill CLI (see the CLI section on this page) and run the commands below. To add only the shareskill skill by hand, download it from {{ORIGIN}}/skills/shareskill/SKILL.md and save it as `~/.claude/skills/shareskill/SKILL.md`.",
				code: "shareskill login --server {{ORIGIN}}\nshareskill install-self-skill --client claude-code\nshareskill hooks install --client claude-code   # check for skill updates when a session starts",
				codeLang: "sh",
			},
			{
				title: "Try it",
				body: "Start a new session (or run `/reload-skills`) and ask the prompt below.",
			},
		],
		tryPrompt: TRY_PROMPT,
		notes: [
			"Claude Code doesn't render the control panel (MCP Apps). Use the one on your Account page, or ask Claude: the same actions are available as tools.",
			"Skills over MCP isn't available in `claude -p`, cloud sessions, the Agent SDK, with a custom `ANTHROPIC_BASE_URL`, and is still rolling out for API key and Console logins. The tools work everywhere.",
			"If no shareskill skills appear, check that `/mcp` shows shareskill as connected, then see the MCP skills troubleshooting table in Claude Code's docs. Installing with the CLI always works.",
		],
		sources: ["https://code.claude.com/docs/en/mcp", "https://code.claude.com/docs/en/skills"],
		verifiedOn: VERIFIED_ON,
	},
	{
		id: "claude-apps",
		name: "Claude",
		tagline: "claude.ai and the Claude desktop and mobile apps",
		kind: "web",
		skillsOverMcp: "beta",
		rendersPanel: true,
		cliInstall: false,
		steps: [
			{
				title: "Add shareskill as a custom connector",
				body: "On claude.ai, open Customize > Connectors (claude.ai/customize/connectors), select Add, then Add custom connector.\n\nOn a Team or Enterprise plan, an Owner adds it once for everyone instead, in Organization settings > Connectors: Add, the custom connector option, then Web if asked. Members then go straight to step 3.",
			},
			{
				title: "Enter the server URL",
				body: "Paste this URL, click Continue and name the connector shareskill. Keep the sign-in settings Claude detects (OAuth). If it asks you to pick an OAuth client, choose Automatic registration (DCR). Then click Add.",
				code: "{{MCP_URL}}",
				codeLang: "text",
			},
			{
				title: "Connect and sign in",
				body: "Click Connect on the shareskill connector and finish signing in in the browser. Connectors are saved to your Claude account, so Claude Desktop and the mobile apps get shareskill too.",
			},
			{
				title: "Open the control panel",
				body: "Ask Claude to \"open my shareskill control panel\" to manage sharing, your skill list and transfers right in the chat.\n\nOn claude.ai on the web, skills shared with you also show up as native skills (Skills over MCP, beta). Where they don't, Claude reads a skill inline with the `use_skill_in_chat` tool.",
			},
			{
				title: "Try it",
				body: "Start a new chat, check that shareskill is turned on under Connectors in the + menu, and ask the prompt below.",
			},
		],
		tryPrompt: TRY_PROMPT,
		notes: [
			"Custom connectors work on Free (one custom connector), Pro, Max, Ultra, Team and Enterprise plans.",
			"Skills over MCP is in beta on claude.ai on the web. It is on by default for Pro, Max and Ultra. On Team, an Owner turns on Skills over MCP in Organization settings > Connectors, and Skills must also be on. It isn't on the web for Enterprise yet, and the Claude desktop app doesn't load skills from connectors.",
			"To get the shareskill skill where skills over MCP isn't available: download it from {{ORIGIN}}/skills/shareskill/SKILL.md, put it in a folder named `shareskill`, zip that folder, and upload it in Customize > Skills (+, Create skill, Upload a skill). This needs Code execution and file creation turned on.",
			"Claude connects to shareskill from Anthropic's cloud, so the server must be reachable from the internet on port 443. If sign-in fails with a redirect URI error, ask your shareskill admin to allow `https://claude.ai/api/mcp/auth_callback`.",
			"Claude Desktop's Code tab is Claude Code: follow the Claude Code guide there.",
		],
		sources: [
			"https://claude.com/docs/connectors/custom/add-unlisted",
			"https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
			"https://claude.com/changelog/mcp-servers-now-deliver-skills",
			"https://support.claude.com/en/articles/13454812-use-interactive-connectors-in-claude",
			"https://support.claude.com/en/articles/12512180",
			"https://claude.com/docs/connectors/building/authentication",
		],
		verifiedOn: VERIFIED_ON,
	},
	{
		id: "codex",
		name: "Codex",
		tagline: "OpenAI's coding agent: the CLI, the IDE extension and Codex in the ChatGPT desktop app",
		kind: "terminal",
		skillsOverMcp: "no",
		rendersPanel: false,
		cliInstall: true,
		steps: [
			{
				title: "Add the shareskill MCP server",
				body: "Run this in your shell. Codex detects that shareskill uses OAuth and opens your browser to sign in. The Codex IDE extension and Codex in the ChatGPT desktop app share this configuration.",
				code: "codex mcp add shareskill --url {{MCP_URL}}",
				codeLang: "sh",
			},
			{
				title: "Or add it to config.toml",
				body: "If you prefer editing the file, add this block instead, then sign in (next step).",
				code: '[mcp_servers.shareskill]\nurl = "{{MCP_URL}}"',
				codeLang: "toml",
				file: "~/.codex/config.toml",
			},
			{
				title: "Sign in",
				body: "If the browser didn't open, or you edited the file, run this and finish signing in in the browser. On a machine without a browser, add `--no-browser`.",
				code: "codex mcp login shareskill",
				codeLang: "sh",
			},
			{
				title: "Install the CLI and the shareskill skill",
				body: "Codex doesn't load skills over MCP yet, so install skills on disk. Install the shareskill CLI (see the CLI section on this page), then run the commands below. To add only the shareskill skill by hand, download it from {{ORIGIN}}/skills/shareskill/SKILL.md and save it as `~/.agents/skills/shareskill/SKILL.md`.",
				code: "shareskill login --server {{ORIGIN}}\nshareskill install-self-skill --client codex\nshareskill hooks install --client codex   # then trust the hook in /hooks",
				codeLang: "sh",
			},
			{
				title: "Try it",
				body: "Start a new Codex session and ask the prompt below.",
			},
		],
		tryPrompt: TRY_PROMPT,
		notes: [
			"Use a current Codex release. Remote MCP servers with OAuth need no feature flag (since v0.77.0).",
			"Codex doesn't support skills over MCP (SEP-2640) yet; the request is open as openai/codex#48000. Ask Codex to install a skill with the CLI, or use the `use_skill_in_chat` tool.",
			"The Codex CLI doesn't render the control panel. Use the one on your Account page.",
			"In the ChatGPT desktop app you can also add the server in Codex's Settings > MCP servers > Add server, restart, then Authenticate.",
		],
		sources: [
			"https://learn.chatgpt.com/docs/extend/mcp",
			"https://learn.chatgpt.com/docs/build-skills",
			"https://github.com/openai/codex/blob/main/codex-rs/cli/src/mcp_cmd.rs",
			"https://github.com/openai/codex/issues/48000",
		],
		verifiedOn: VERIFIED_ON,
	},
	{
		id: "opencode",
		name: "OpenCode",
		tagline: "The open source coding agent, in the terminal and on the desktop",
		kind: "terminal",
		skillsOverMcp: "experimental",
		rendersPanel: false,
		cliInstall: true,
		steps: [
			{
				title: "Add the shareskill MCP server",
				body: "On OpenCode 2, run this. `--global` makes shareskill available in every project.",
				code: "opencode mcp add shareskill --global --url {{MCP_URL}}",
				codeLang: "sh",
			},
			{
				title: "Or, on OpenCode 1.x, edit opencode.json",
				body: "Add the shareskill entry to the `mcp` block of your global config, keeping what's already there. OpenCode 2 also accepts this form.",
				code: '{\n  "$schema": "https://opencode.ai/config.json",\n  "mcp": {\n    "shareskill": {\n      "type": "remote",\n      "url": "{{MCP_URL}}",\n      "enabled": true\n    }\n  }\n}',
				codeLang: "json",
				file: "~/.config/opencode/opencode.json",
			},
			{
				title: "Sign in",
				body: "Run this and finish signing in in the browser. Inside OpenCode 2 you can also run `/mcps` and select shareskill.",
				code: "opencode mcp auth shareskill",
				codeLang: "sh",
			},
			{
				title: "Optional: turn on skills over MCP (experimental)",
				body: "OpenCode 2.4.2 and later can load skills from shareskill as native skills named `shareskill:<skill>`, behind an experimental flag. Add this to the same config file, or set `OPENCODE_FLAGS=mcp_skills` in your environment.",
				code: '{\n  "experimental": {\n    "mcp_skills": true\n  }\n}',
				codeLang: "json",
				file: "~/.config/opencode/opencode.json",
			},
			{
				title: "Optional: install the CLI and the shareskill skill",
				body: "To put skills on disk, install the shareskill CLI (see the CLI section on this page) and run the commands below. To add only the shareskill skill by hand, download it from {{ORIGIN}}/skills/shareskill/SKILL.md and save it as `~/.config/opencode/skills/shareskill/SKILL.md`.",
				code: "shareskill login --server {{ORIGIN}}\nshareskill install-self-skill --client opencode",
				codeLang: "sh",
			},
			{
				title: "Try it",
				body: "Restart OpenCode and ask the prompt below.",
			},
		],
		tryPrompt: TRY_PROMPT,
		notes: [
			"OpenCode 2 is installed from opencode.ai/v2/install, Homebrew (`anomalyco/tap/opencode-v2`) or npm `@opencode/cli`; the `opencode-ai` npm package is still OpenCode 1.x, which has no skills over MCP.",
			"A project `opencode.json` with its own `experimental` block hides the global `mcp_skills` setting. `OPENCODE_FLAGS=mcp_skills` always applies.",
			"OpenCode doesn't render the control panel yet. Use the one on your Account page.",
			"OpenCode also reads skills from `~/.claude/skills` and `~/.agents/skills`, so skills you installed for Claude Code or Codex show up too.",
		],
		sources: [
			"https://opencode.ai/docs/mcp-servers/",
			"https://opencode.ai/v1/docs/mcp-servers/",
			"https://opencode.ai/docs/migrate-v1/",
			"https://opencode.ai/docs/skills/",
			"https://github.com/anomalyco/opencode/pull/66201",
		],
		verifiedOn: VERIFIED_ON,
	},
	{
		id: "pi",
		name: "Pi",
		tagline: "The minimal, extensible coding agent for the terminal",
		kind: "terminal",
		skillsOverMcp: "no",
		rendersPanel: false,
		cliInstall: true,
		steps: [
			{
				title: "Add the shareskill MCP server",
				body: "Pi has MCP built in (Pi 0.99.0 or later; 1.5.0 or later recommended). Run this to add shareskill for every project.",
				code: "pi mcp add shareskill --url {{MCP_URL}}",
				codeLang: "sh",
			},
			{
				title: "Or add it to mcp.json",
				body: "If you prefer editing the file, add shareskill under `mcpServers`, keeping any servers already there. Don't add an Authorization header: Pi only signs in with OAuth when there isn't one.",
				code: '{\n  "mcpServers": {\n    "shareskill": {\n      "url": "{{MCP_URL}}"\n    }\n  }\n}',
				codeLang: "json",
				file: "~/.pi/agent/mcp.json",
			},
			{
				title: "Sign in",
				body: "Run this and approve the sign-in in the browser it opens. Inside Pi you can also run `/mcp` and choose Sign in. If Pi was already running, run `/reload` first.",
				code: "pi mcp login shareskill",
				codeLang: "sh",
			},
			{
				title: "Install the CLI and the shareskill skill",
				body: "Pi doesn't load skills over MCP, so install skills on disk. Install the shareskill CLI (see the CLI section on this page), then run the commands below. To add only the shareskill skill by hand, download it from {{ORIGIN}}/skills/shareskill/SKILL.md and save it as `~/.pi/agent/skills/shareskill/SKILL.md`.",
				code: "shareskill login --server {{ORIGIN}}\nshareskill install-self-skill --client pi\nshareskill hooks install --client pi   # check for skill updates when Pi starts",
				codeLang: "sh",
			},
			{
				title: "Try it",
				body: "Run `/reload` (or start Pi again) and ask the prompt below.",
			},
		],
		tryPrompt: TRY_PROMPT,
		notes: [
			"Pi doesn't support skills over MCP yet (earendil-works/pi#12651) and doesn't render the control panel. Use the tools, the CLI and your Account page.",
			"If you use the `pi-mcp-adapter` extension, it replaces Pi's built-in MCP support and its own setup applies instead.",
			"Pi also reads skills from `~/.agents/skills`, so skills you installed for Codex show up in Pi too.",
		],
		sources: [
			"https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md",
			"https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md",
			"https://github.com/earendil-works/pi/blob/main/packages/coding-agent/CHANGELOG.md",
		],
		verifiedOn: VERIFIED_ON,
	},
	{
		id: "chatgpt",
		name: "ChatGPT",
		tagline: "OpenAI's chat app, on the web",
		kind: "web",
		skillsOverMcp: "no",
		rendersPanel: true,
		cliInstall: false,
		steps: [
			{
				title: "Check who can add it",
				body: "Custom MCP servers need ChatGPT Business, Enterprise or Edu (Pro gets read-only access). On Business, only workspace admins and owners can add one, so ask an admin to add shareskill for your workspace. On Enterprise and Edu, admins can grant the \"Create plugins with MCPs\" permission.",
			},
			{
				title: "Add shareskill as a custom MCP server",
				body: "On chatgpt.com, open Plugins, select +, then Add custom MCP server. Name it shareskill, paste this URL as the Server URL under Connection, and choose OAuth for authentication. Select \"I understand and want to continue\", then Create as a plugin.",
				code: "{{MCP_URL}}",
				codeLang: "text",
			},
			{
				title: "Install it and sign in",
				body: "Install the shareskill plugin and finish signing in in the browser window it opens.",
			},
			{
				title: "Use skills in the chat",
				body: "ChatGPT has no skills folder and doesn't load skills over MCP, so ask for a skill by name and ChatGPT reads it inline with the `use_skill_in_chat` tool. Ask to \"open my shareskill control panel\" to manage sharing and transfers in the chat.",
			},
			{
				title: "Try it",
				body: "Start a new chat with shareskill turned on and ask the prompt below.",
			},
		],
		tryPrompt: TRY_PROMPT,
		notes: [
			"Custom MCP servers work in ChatGPT on the web only, not in the mobile apps.",
			"ChatGPT asks you to approve every tool that changes something (sharing, publishing). Making a skill company-wide, transferring or deleting it also needs your confirmation on shareskill.",
			"If sign-in fails with a redirect URI error, ask your shareskill admin to allow ChatGPT's redirect URL (`https://chatgpt.com/connector_platform_oauth_redirect`, or the one shown on the plugin's settings page).",
		],
		sources: [
			"https://help.openai.com/en/articles/12584461",
			"https://developers.openai.com/api/docs/guides/developer-mode",
			"https://developers.openai.com/apps-sdk/mcp-apps-in-chatgpt",
			"https://developers.openai.com/apps-sdk/build/auth",
		],
		verifiedOn: VERIFIED_ON,
	},
];

/**
 * A prompt the user can paste into any agent to get it to connect and set up
 * shareskill. Read-only by design: it never asks the agent to publish or share.
 */
export const genericSetupPrompt = [
	"Set up shareskill, my company's private Agent Skills registry, for yourself.",
	"",
	"1. Connect its MCP server at {{MCP_URL}} (remote, Streamable HTTP, OAuth sign-in) using your own harness's mechanism, under the name shareskill. For example:",
	"   - Claude Code: claude mcp add --transport http shareskill --scope user {{MCP_URL}}",
	"   - Codex: codex mcp add shareskill --url {{MCP_URL}}",
	"   - OpenCode: opencode mcp add shareskill --global --url {{MCP_URL}} (OpenCode 1.x: a \"remote\" entry under \"mcp\" in ~/.config/opencode/opencode.json)",
	"   - Pi: pi mcp add shareskill --url {{MCP_URL}}",
	"   Don't add an API key or Authorization header. If you can't change your own configuration (for example in a chat app), tell me the exact steps for this app and wait while I do them.",
	"2. Sign-in happens in my browser the first time the server connects (e.g. /mcp in Claude Code, codex mcp login shareskill, opencode mcp auth shareskill, pi mcp login shareskill). Start it or tell me how, and wait for me to finish. If the shareskill tools only appear after a restart or reload, tell me, and I'll paste this prompt again afterwards.",
	"3. Call the shareskill tool setup_shareskill with client set to what you are: claude-code, codex, opencode, pi, or other. Save the SKILL.md it returns, exactly as given, where it says. If the shareskill CLI is installed and signed in, `shareskill install-self-skill` does this instead. If you can't write files, show me the path and the file so I can save it. New skills may only appear after a restart or reload.",
	"4. Call whoami, then summarise who I'm signed in as and which skills are shared with me (search_skills).",
	"",
	"This is setup only: don't publish, share, unshare, transfer or delete anything, and don't change any skill's visibility or my skill list.",
].join("\n");

/** Shared with the skill service and the CLI (same placeholder rules). */
export { fillPlaceholders } from "@shareskill/core";
