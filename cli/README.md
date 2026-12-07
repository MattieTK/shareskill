# @shareskill/cli: `shareskill`

The command-line client for shareskill (see [`docs/SPEC.md`](../docs/SPEC.md) §10). Use it to:

- sign in to your company's shareskill server
- search for and install skills into your local agent clients
- keep installed skills up to date
- publish, share, transfer and delete your own skills

For Pi it is the main interface; Pi now has MCP too (see the client table). The CLI ships the `shareskill` skill that teaches agents how to use shareskill (over MCP and through this CLI); `install-self-skill` installs it.

## Install

```sh
pnpm install
pnpm --filter @shareskill/cli build      # → cli/dist/shareskill.mjs (single ESM file, Node ≥ 20.3)
npm i -g ./cli                           # puts `shareskill` on PATH
# or copy the file anywhere on PATH:
cp cli/dist/shareskill.mjs ~/.local/bin/shareskill && chmod +x ~/.local/bin/shareskill
```

The bundle includes `@shareskill/core` and `zod` and needs nothing else at runtime. All dependencies are devDependencies, so `npm i -g ./cli` installs no other packages. The Worker may serve `dist/shareskill.mjs` directly later.

Then:

```sh
shareskill login --server https://skills.example.com
shareskill hooks install          # check for updates when your agents start
shareskill install-self-skill     # teach your agents to use shareskill (MCP tools and this CLI)
```

## Commands

Every command prints human-readable output by default. With `--json`, stdout carries exactly one JSON document and progress goes to stderr. In `--json` mode the CLI never prompts.

| Command | What it does |
|---|---|
| `login [--server URL] [--no-browser]` | Browser sign-in: OAuth 2.1 authorization code + PKCE (S256) with a loopback redirect |
| `logout` | Deletes the local tokens |
| `whoami` | Signed-in user, server and counts |
| `search [query] [--mine\|--shared\|--company] [--limit N]` | Search the skills you can see |
| `info <id> [--version N]` | Metadata, files, versions, flags, and SKILL.md (between "untrusted content" delimiters) |
| `install <id> [--client c…\|--all-detected] [--project] [--version N] [--as name] [--auto-update] [--yes]` | Download, verify, install |
| `uninstall <id> [--client c…] [--project]` | Removes copies shareskill installed (and only those) |
| `list` | Installed skills from the lockfile, with each copy's state on disk |
| `update [<id>\|--all] [--check] [--yes]` | `--check` (or no argument) lists available updates with changelog and file diff. `<id>`/`--all` applies them |
| `auto-update <id> on\|off` | Opts a skill in or out of automatic updates by `sync` (off by default) |
| `publish <dir> [--changelog T] [--visibility V] [--ack ID…] [--dry-run]` | Validates locally, then uploads |
| `share <id> [--email A…] [--visibility private\|people\|company]` | Shares a skill. Grants only apply while visibility is `people`, so to share a private skill with someone use `--email A --visibility people`. Making it company-visible needs a confirmation |
| `unshare <id> --email A…` | Removes grants |
| `transfer <id> --to EMAIL` | Offers ownership to someone (needs a confirmation) |
| `transfers`, `accept <tid>`, `decline <tid>` | List and answer transfers |
| `delete <id>` | Deletes a skill from the registry (needs a confirmation). Installed copies stay on disk |
| `stats [<id>]` | Install counts for your skills (no id: all of them, in one `GET /api/v1/stats`) |
| `clients` | Detected clients, their skill directories, the directories they also read, and hook status |
| `hooks install\|uninstall [--client c…]` | Wires `shareskill sync` into each client's session start |
| `sync [--hook <client>]` | Quiet update check for hooks. Always exits 0 and gives up after 3 s |
| `install-self-skill [--client c…\|--all-detected] [--project] [--as name]` | Installs the `shareskill` skill into each chosen client (default: the detected ones; shared folders get one copy). The skill is the repo's `skills/shareskill/SKILL.md`, bundled at build time, with `{{ORIGIN}}`/`{{MCP_URL}}`/`{{HOST}}` filled in for the configured server: `--server`, else `SHARESKILL_SERVER`, else the server you logged in to. With none of those it stops with `no_server` (exit 4) instead of writing a skill without a server. Re-running replaces the copy it installed (e.g. after a CLI upgrade or a server change) |

Skill ids look like `@handle/skill-name`. The leading `@` is optional.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | error |
| 2 | usage error |
| 3 | **confirmation pending** (timed out waiting, or `--no-wait`); re-run with `--confirmation=<id>` |
| 4 | not signed in, or the session expired |
| 5 | publish blocked (validation errors or unacknowledged secret findings) |
| 6 | install conflict (the target folder is not ours, or belongs to another skill) |
| 7 | network error |

With `--json`, errors print as `{"error": {"code", "message", "hint", "details"?, "exit_code"}}`.

### Confirmations

Some actions need a confirmation:
- `publish --ack`
- `share --visibility company`
- `transfer`
- `delete`

When the server answers `{confirmation_required}` (HTTP 202), the CLI prints the URL and tries to open the browser (`open` on macOS, `xdg-open` on Linux, `cmd /c start` on Windows; never with `--no-browser` or `SHARESKILL_NO_BROWSER=1`). It then polls `GET /api/v1/confirmations/:id` every 2 s for up to 10 minutes and retries the original request (same body) with `confirmation_id`. If the user pressed Cancel, the command fails with `confirmation_cancelled` (exit 1), both when polling sees `cancelled` and when a retry with that `--confirmation` id gets the server's `{cancelled: true}`.

For agents, `--no-wait` exits right away with code 3 and puts `{confirmation_id, url}` in `error.details`. After the user confirms in the browser, re-run the same command with `--confirmation=<id>`.

## Clients and skill directories

Every path below was checked on **2026-12-07**. The same sources are cited next to each entry in the client table, [`packages/core/src/clients.ts`](../packages/core/src/clients.ts). It lives in `@shareskill/core` (paths only, no Node APIs) so the Worker's `setup_shareskill` MCP tool tells agents the same folders; [`src/clients/registry.ts`](src/clients/registry.ts) binds it to the real home, environment and `node:path`.

| Client | User scope (install target) | Project scope | Also reads | Detected by | Sources |
|---|---|---|---|---|---|
| Claude Code (`claude-code`) | `~/.claude/skills` (`$CLAUDE_CONFIG_DIR/skills`) | `.claude/skills` (cwd and parents up to the repo root) | (none) | `claude` on PATH, or `~/.claude` | https://code.claude.com/docs/en/skills, https://code.claude.com/docs/en/env-vars |
| Codex CLI (`codex`) | `~/.agents/skills` | `.agents/skills` (cwd up to the repo root) | `$CODEX_HOME/skills` (deprecated, default `~/.codex/skills`), `.codex/skills` | `codex` on PATH, or `~/.codex` (`$CODEX_HOME`) | https://learn.chatgpt.com/docs/build-skills (formerly developers.openai.com/codex), `codex-rs/ext/skills/src/host_roots.rs` in github.com/openai/codex |
| OpenCode (`opencode`) | `~/.config/opencode/skills` (`$XDG_CONFIG_HOME/opencode/skills`) | `.opencode/skills` (walks up from cwd) | `~/.claude/skills`, `~/.agents/skills`, `.claude/skills`, `.agents/skills` | `opencode` on PATH, or `~/.config/opencode` | https://opencode.ai/docs/skills/, https://opencode.ai/v1/docs/skills/, https://opencode.ai/v1/docs/cli/ |
| Pi (`pi`) | `~/.pi/agent/skills` (`$PI_CODING_AGENT_DIR/skills`) | `.pi/skills` (cwd only, needs project trust) | `~/.agents/skills`, `.agents/skills` (cwd up to the repo root) | `pi` on PATH, or `~/.pi/agent` | https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md, `docs/configuration.md` |
| ChatGPT | no local filesystem | | | | Ignored by the CLI. Use the MCP tool `use_skill_in_chat` |

**Not verified, or only implied:**
- **Claude Code:** the docs say `CLAUDE_CONFIG_DIR` moves `~/.claude`; that skills then live under it is implied, not stated.
- **OpenCode desktop:** where the app keeps its config. The V2 docs say V1 and V2 share config locations.
- **Pi:** the repo moved from `badlogic/pi-mono` to `earendil-works/pi`, and the npm package is now `@earendil-works/pi-coding-agent`. **Pi now has built-in MCP support** (`docs/mcp.md`), which differs from SPEC §2's "no MCP".

**Avoiding double installs.** Some clients read other clients' folders. The planner (`planTargets`) installs one copy per folder, and a client that already reads a folder being written for another client shares that copy:
- Claude Code + OpenCode → one copy in `~/.claude/skills` (OpenCode reads it).
- Codex + Pi and/or OpenCode → one copy in `~/.agents/skills`.
- A client on its own gets its native folder, e.g. OpenCode alone → `~/.config/opencode/skills`, and Pi alone → `~/.pi/agent/skills`. Installing for one client therefore doesn't make the skill appear in other clients the user didn't choose.

Clients are planned in the order Claude Code, Codex, OpenCode, Pi. If OpenCode has `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` or `OPENCODE_DISABLE_EXTERNAL_SKILLS` set in the CLI's environment, it doesn't share a copy with Claude Code.

The lockfile records one entry per client, and several entries can share a path. `uninstall --client X` keeps a shared folder until the last client using it is removed.

Known edge case: if Pi alone installed a skill into `~/.pi/agent/skills` and you later install the same skill for Codex (into `~/.agents/skills`), Pi sees two copies. Pi keeps the first and warns.

**Overrides**, in order of precedence:
1. env `SHARESKILL_<CLIENT>_USER_DIR` / `SHARESKILL_<CLIENT>_PROJECT_DIR`, e.g. `SHARESKILL_CLAUDE_CODE_USER_DIR`, `SHARESKILL_CODEX_PROJECT_DIR`
2. `~/.shareskill/config.json`:
   ```json
   { "clients": { "codex": { "userDir": "~/my/skills" }, "pi": { "disabled": true } },
     "defaultClients": ["claude-code", "pi"] }
   ```
3. the client's own env vars (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME`, `PI_CODING_AGENT_DIR`)

**Choosing clients for `install`:**
1. `--client` (repeatable or comma-separated; `all` means every client)
2. `defaultClients` from the config
3. the detected clients: in an interactive terminal the CLI asks; otherwise it uses all of them

`--project` installs under the nearest ancestor of the cwd that contains `.git`, or the cwd itself if there is none.

## Session-start hooks (`shareskill hooks install`)

| Client | Mechanism | What is written |
|---|---|---|
| Claude Code | `SessionStart` hook in `~/.claude/settings.json` ([docs](https://code.claude.com/docs/en/hooks)) | Appends `{"matcher":"startup","hooks":[{"type":"command","command":"shareskill sync --hook claude-code","timeout":10}]}` to `hooks.SessionStart`. `sync --hook claude-code` prints JSON `hookSpecificOutput.additionalContext`, plus `reloadSkills: true` when it updated a skill, so the update applies to the session that is starting |
| Codex | `$CODEX_HOME/hooks.json` ([docs](https://learn.chatgpt.com/docs/hooks); shape checked in `codex-rs/config/src/hook_config.rs`) | The same `{"hooks":{"SessionStart":[…]}}` structure (top-level keys other than `description`/`hooks` are rejected by Codex). **Codex runs new or changed hooks only after you trust them in `/hooks`.** |
| OpenCode | Plugin file `~/.config/opencode/plugins/shareskill-sync.js` ([V1 docs](https://opencode.ai/v1/docs/plugins/)) | Owned file. On the first `session.created` event it runs `shareskill sync`. Written for the **V1** plugin API, the current npm release. OpenCode V2 changed the plugin API, and loading this file there is **unverified** |
| Pi | Extension file `~/.pi/agent/extensions/shareskill-sync.ts` ([docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)) | Owned file. On `session_start` with `reason: "startup"` it calls `pi.exec("shareskill", ["sync","--hook","pi"])` and shows the line through `ctx.ui.notify` if that exists |

Hooks install is idempotent:
- It only touches hook entries whose command contains `sync --hook`, or files carrying the `shareskill:managed-hook` marker.
- Every other key in a settings file is kept. JSON files are rewritten with 2-space indentation.
- It refuses to edit a settings file that isn't valid JSON, and never overwrites a plugin or extension file it didn't write.
- `hooks uninstall` removes exactly what was added.

If `shareskill` isn't on PATH, the hook command uses `node /abs/path/to/shareskill.mjs` instead. The command prints exactly what it changed for each client. A client without a hook mechanism would be reported as "unsupported"; all four current clients have one.

`sync`:
- applies updates only for skills with `autoUpdate: true`
- prints at most one line, e.g. `shareskill: updated @a/b to v3; 2 updates available (run `shareskill update --check`)`
- stays silent when there is nothing to report, when you are not logged in, when another shareskill process holds the lock, or on any network or other error
- has a 3 s overall budget and always exits 0

## Files

| Path | Contents |
|---|---|
| `~/.shareskill/` (or `$SHARESKILL_HOME`) | Directory mode 0700. Client skill directories still come from `HOME` (and the client env vars below), so for a fully isolated run set both, as `pnpm e2e` does |
| `config.json` | Server URL, OAuth `client_id`, tokens, client overrides. Mode 0600, written atomically (temp file + fsync + rename) |
| `shareskill.lock.json` | `{lockfileVersion: 1, skills: {"@ns/name": {version, sha256, autoUpdate, installs: [{client, scope, path}], installedAt, updatedAt}}}`. Mode 0600, written atomically |
| `shareskill.lock.json.lock` | Cross-process mutex (O_EXCL). It counts as stale when the owning PID on this host is gone, or when it hasn't been touched for 5 minutes (the holder refreshes it every 30 s) |
| `staging/` | Temporary unpack directory for installs, cleaned up after each install |

Installed skill folders contain `.shareskill.json` (`{id, version, sha256, local_name?, installed_at, server}`).

Tokens are kept in `config.json`, not the OS keychain, as SPEC §10 allows. A keychain backend would be an easy follow-up.

## Install pipeline

1. **Pre-check targets.** If a target exists without a marker, or its marker belongs to a different skill, the CLI refuses (exit 6) and suggests `--as <name>`.
2. **Download.** `POST /api/v1/skills/:ns/:name/download`, then `GET` the signed URL without an `Authorization` header.
3. **Verify.** Check the bundle's sha256 against the response, then `unpackBundle` from core, which enforces the bundle safety rules (no symlinks, no traversal, file-type allowlist, limits). Each file's hash is also compared with the manifest.
4. **Show flags.** Print executable files and `allowed-tools`, merging what the server reports with what the bundle actually contains. In an interactive terminal, a skill with executables needs a y/N unless `--yes` is given.
5. **Stage.** Write the files into `~/.shareskill/staging/<name>-<rand>/` with modes 0644/0755, rewrite the SKILL.md `name:` for `--as`, and add the marker.
6. **Place.** Copy to a hidden sibling of each target, then rename it into place. An existing copy of the same skill is moved aside first and deleted afterwards, and ownership is checked again just before the rename.
7. **Record.** Update the lockfile. There is one version per skill, so other recorded copies move to the same version. Then call `POST /api/v1/installs` once per client; if that fails the CLI only warns.

`uninstall` removes a folder only when its marker names the skill being uninstalled. A folder whose marker is missing is left alone with a warning.

## Publish pipeline

1. **Read the folder.** `.git`, `node_modules`, `.DS_Store` and `.shareskill.json` are skipped at any depth, and symlinks are an error.
2. **Validate locally** with `validateFiles` from core, with `expectedName` set to the folder name. Errors and warnings are listed. Secret findings are listed only as rule, path:line, severity, the **redacted preview** from core, and the finding id; the secret itself is never printed.
3. **Stop if needed.** Errors, or findings that haven't been acknowledged, exit with code 5. The hint explains removing the secret, adding `shareskill:allow-secret`, or passing `--ack <id>` (which needs a browser confirmation).
4. **Upload.** `POST /uploads {size_bytes, sha256}`, then `PUT` the tar.gz to the signed URL (no auth header, `Content-Type: application/gzip`), then `POST /uploads/:id/finalize {changelog?, visibility?, acknowledge_findings?, confirmation_id?}`.
5. **Handle the response.**
   - `{findings}` (e.g. from the server's `EXTRA_SECRET_PATTERNS`) is reported the same way.
   - `{confirmation_required}` goes through the confirmation flow.
   - A 422 `validation_failed` prints the server's `details`.
   - If finalizing after a confirmation returns `*not_found*`, `*expired*` or `*gone*`, the CLI uploads again once.

## Security notes

- Tokens are never printed, including in `--json` output and error messages. Tokens are sent only to the server they were issued for: `--server` pointing elsewhere drops the stored session.
- Non-local servers must use `https://`. `http://` is accepted only for localhost and 127.0.0.1.
- `login` registers a fresh public client each time (DCR registrations expire after inactivity). It listens only on `127.0.0.1` on a random port, checks `state`, and gives up after 5 minutes.
- Downloads are verified twice, by bundle sha256 and per-file manifest hash, and unpacked by core's hardened tar reader. Every write is checked again to stay inside the skill folder.
- The CLI never modifies or deletes a folder without its own marker, and never overwrites a hook or plugin file it didn't write.
- Skill content is untrusted. `info` prints SKILL.md between delimiters, and the bundled skill tells agents to treat other people's skills as reference material and never to share or delete without the user asking.

## Environment

| Variable | Effect |
|---|---|
| `SHARESKILL_HOME` | Where config, lockfile and staging live (default `~/.shareskill`) |
| `SHARESKILL_SERVER` | Server URL, instead of the one stored by `login` |
| `SHARESKILL_NO_BROWSER=1` | Never open a browser (login and confirmations only print the URL); for headless machines, agents and the e2e run |
| `SHARESKILL_<CLIENT>_USER_DIR` / `_PROJECT_DIR` | Client directory overrides (see above) |

## Development

```sh
pnpm --filter @shareskill/cli typecheck
pnpm --filter @shareskill/cli test       # vitest; fake SHARESKILL_HOME/HOME + in-process fake server (test/fake-server.ts)
pnpm --filter @shareskill/cli build
```

The tests run every command in-process through `run(argv, ctx)` with a fake `Ctx` (env, home, captured output, a stub browser, an instant clock). `test/fake-server.ts` implements the OAuth endpoints and the §9.2 subset the CLI uses, with the real Worker's status codes (201, 202, 200 `{cancelled}`).

Against the real Worker: `pnpm e2e` at the repo root builds the CLI and runs it (with a fake HOME) through publish, share, install, update, confirmations, transfer, delete and the secret-scan flow; see [`scripts/e2e/README.md`](../scripts/e2e/README.md).
