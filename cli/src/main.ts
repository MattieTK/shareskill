import { parseArgs, type ParseArgsConfig } from "node:util";
import { login, logout, whoami } from "./commands/account.ts";
import { info, search } from "./commands/browse.ts";
import { clients, hooks } from "./commands/clients.ts";
import { CONFIRM_OPTIONS, type Cmd, type Values } from "./commands/common.ts";
import { install, installSelfSkill, listInstalled, uninstall } from "./commands/install.ts";
import { deleteSkill, respond, share, stats, transfer, transfers, unshare } from "./commands/manage.ts";
import { publish } from "./commands/publish.ts";
import { autoUpdate, sync, update } from "./commands/update.ts";
import type { Ctx } from "./context.ts";
import { CliError, EXIT, usageError } from "./errors.ts";
import { Output } from "./output.ts";
import { VERSION } from "./version.ts";

type Options = NonNullable<ParseArgsConfig["options"]>;

interface Command {
  usage: string;
  summary: string;
  options?: Options;
  run(c: Cmd): Promise<number | void>;
}

const CLIENT_OPTS = { client: { type: "string", multiple: true, short: "c" }, "all-detected": { type: "boolean" }, project: { type: "boolean" } } as const;

const COMMANDS: Record<string, Command> = {
  login: { usage: "login [--server URL] [--no-browser]", summary: "Sign in through your browser (OAuth + PKCE)", options: { server: { type: "string" }, "no-browser": { type: "boolean" } }, run: login },
  logout: { usage: "logout", summary: "Forget the local session tokens", run: logout },
  whoami: { usage: "whoami", summary: "Show the signed-in user and server", run: whoami },
  search: { usage: "search [query] [--mine|--shared|--company] [--limit N]", summary: "Search skills you can see", options: { mine: { type: "boolean" }, shared: { type: "boolean" }, company: { type: "boolean" }, limit: { type: "string" } }, run: search },
  info: { usage: "info <id> [--version N]", summary: "Show a skill's metadata, files, versions and SKILL.md", options: { version: { type: "string" } }, run: info },
  install: {
    usage: "install <id> [--client <c>...|--all-detected] [--project] [--version N] [--as <local-name>] [--auto-update] [--yes]",
    summary: "Install a skill into your agent clients",
    options: { ...CLIENT_OPTS, version: { type: "string" }, as: { type: "string" }, "auto-update": { type: "boolean" }, yes: { type: "boolean", short: "y" } },
    run: install,
  },
  uninstall: { usage: "uninstall <id> [--client <c>...] [--project]", summary: "Remove installed copies (only ones skillshare installed)", options: { client: CLIENT_OPTS.client, project: { type: "boolean" } }, run: uninstall },
  list: { usage: "list", summary: "List installed skills", run: listInstalled },
  update: { usage: "update [<id>|--all] [--check] [--yes]", summary: "Check for or apply updates", options: { all: { type: "boolean" }, check: { type: "boolean" }, yes: { type: "boolean", short: "y" } }, run: update },
  "auto-update": { usage: "auto-update <id> on|off", summary: "Opt a skill in or out of automatic updates by `sync`", run: autoUpdate },
  publish: {
    usage: "publish <dir> [--changelog TEXT] [--visibility private|people|company] [--ack <finding-id>...] [--dry-run]",
    summary: "Validate and publish a skill folder",
    options: { changelog: { type: "string" }, visibility: { type: "string" }, ack: { type: "string", multiple: true }, "dry-run": { type: "boolean" }, ...CONFIRM_OPTIONS },
    run: publish,
  },
  share: { usage: "share <id> [--email ADDR...] [--visibility private|people|company]", summary: "Share with people or change visibility", options: { email: { type: "string", multiple: true }, visibility: { type: "string" }, ...CONFIRM_OPTIONS }, run: share },
  unshare: { usage: "unshare <id> --email ADDR...", summary: "Stop sharing with people", options: { email: { type: "string", multiple: true } }, run: unshare },
  transfer: { usage: "transfer <id> --to EMAIL", summary: "Offer ownership of a skill to someone", options: { to: { type: "string" }, ...CONFIRM_OPTIONS }, run: transfer },
  transfers: { usage: "transfers", summary: "List pending and past transfers", run: transfers },
  accept: { usage: "accept <transfer-id>", summary: "Accept an incoming transfer", run: respond(true) },
  decline: { usage: "decline <transfer-id>", summary: "Decline an incoming transfer", run: respond(false) },
  delete: { usage: "delete <id>", summary: "Delete a skill from skillshare (installed copies stay)", options: { ...CONFIRM_OPTIONS }, run: deleteSkill },
  stats: { usage: "stats [<id>]", summary: "Install counts for your skills", run: stats },
  clients: { usage: "clients", summary: "Detected agent clients and their skill directories", run: clients },
  hooks: { usage: "hooks install|uninstall [--client <c>...]", summary: "Run `skillshare sync` when your agent starts a session", options: { client: CLIENT_OPTS.client }, run: hooks },
  sync: { usage: "sync [--hook <client>]", summary: "Quiet update check for session-start hooks (always exits 0)", options: { hook: { type: "string" } }, run: sync },
  "install-self-skill": {
    usage: "install-self-skill [--client <c>...|--all-detected] [--project] [--as <name>]",
    summary: "Install the `skillshare` skill (filled in for your server) that teaches agents to use skillshare",
    options: { ...CLIENT_OPTS, as: { type: "string" } },
    run: installSelfSkill,
  },
};

const GLOBAL_OPTIONS: Options = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  server: { type: "string" },
};

function mainHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  return `skillshare ${VERSION}: your company's private Agent Skills registry

Usage: skillshare <command> [options]

Commands:
${Object.entries(COMMANDS)
  .map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`)
  .join("\n")}

Global options:
  --json            Machine-readable output (one JSON document on stdout)
  --server URL      Server to use (default: from \`skillshare login\`; env SKILLSHARE_SERVER)
  -h, --help        Help for a command
Confirmations (publish --ack, share --visibility company, transfer, delete):
  --no-wait         Don't wait for the browser; exit ${EXIT.CONFIRMATION_PENDING} with the URL
  --confirmation=ID Resume after confirming in the browser (use "=": ids may start with "-")
  --no-browser      Print the URL instead of opening a browser

Exit codes: 0 ok, 1 error, 2 usage, 3 confirmation pending, 4 not signed in,
            5 publish blocked, 6 install conflict, 7 network error
Environment: SKILLSHARE_HOME (default ~/.skillshare), SKILLSHARE_SERVER,
             SKILLSHARE_<CLIENT>_USER_DIR / _PROJECT_DIR (e.g. SKILLSHARE_CLAUDE_CODE_USER_DIR)
`;
}

function commandHelp(name: string, cmd: Command): string {
  return `skillshare ${cmd.usage}\n\n${cmd.summary}.\n\nAlso: --json, --server URL, --help\n`;
}

function reportError(ctx: Ctx, out: Output, error: unknown): number {
  if (error instanceof CliError) {
    if (out.json) {
      ctx.stdout(
        `${JSON.stringify({ error: { code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}), ...(error.details !== undefined ? { details: error.details } : {}), exit_code: error.exitCode } }, null, 2)}\n`,
      );
    } else {
      ctx.stderr(`error: ${error.message}\n`);
      if (error.hint) ctx.stderr(`  ${error.hint}\n`);
    }
    return error.exitCode;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (out.json) ctx.stdout(`${JSON.stringify({ error: { code: "internal", message, exit_code: EXIT.ERROR } }, null, 2)}\n`);
  else {
    ctx.stderr(`error: ${message}\n`);
    if (ctx.env.SKILLSHARE_DEBUG && error instanceof Error && error.stack) ctx.stderr(`${error.stack}\n`);
    else ctx.stderr("  Set SKILLSHARE_DEBUG=1 for details.\n");
  }
  return EXIT.ERROR;
}

/** Runs the CLI with `argv` (without node/script) and returns the exit code. */
export async function run(argv: string[], baseCtx: Ctx): Promise<number> {
  const json = argv.includes("--json");
  // Agents use --json: never block on a terminal prompt there.
  const ctx: Ctx = json ? { ...baseCtx, interactive: false } : baseCtx;
  const out = new Output(ctx, json);
  const [name, ...rest] = argv;
  if (!name || name === "--help" || name === "-h" || name === "help") {
    const topic = name === "help" ? rest[0] : undefined;
    const cmd = topic ? COMMANDS[topic] : undefined;
    ctx.stdout(cmd && topic ? commandHelp(topic, cmd) : mainHelp());
    return name ? EXIT.OK : EXIT.USAGE;
  }
  if (name === "--version" || name === "-v" || name === "version") {
    ctx.stdout(`${VERSION}\n`);
    return EXIT.OK;
  }
  const cmd = COMMANDS[name];
  if (!cmd) return reportError(ctx, out, usageError(`Unknown command "${name}".`));
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: rest, options: { ...GLOBAL_OPTIONS, ...cmd.options }, allowPositionals: true, strict: true }) as { values: Values; positionals: string[] });
  } catch (error) {
    if (name === "sync") return EXIT.OK; // hooks must never fail the session
    return reportError(ctx, out, usageError((error as Error).message, `Usage: skillshare ${cmd.usage}`));
  }
  if (values.help) {
    ctx.stdout(commandHelp(name, cmd));
    return EXIT.OK;
  }
  try {
    const code = await cmd.run({ ctx, out, values, positionals });
    return typeof code === "number" ? code : EXIT.OK;
  } catch (error) {
    if (name === "sync") return EXIT.OK;
    return reportError(ctx, out, error);
  }
}
