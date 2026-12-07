# End-to-end run

`pnpm e2e` (from the repo root) proves the three packages work together:

1. builds the CLI (`cli/dist/shareskill.mjs`);
2. applies the D1 migrations to a **fresh** local state directory and starts the
   Worker with `cf dev` on `127.0.0.1:<free port>` (localhost only), dev auth on;
3. runs **scenario A** (CLI only) and **scenario B** (MCP, with the MCP TypeScript
   client SDK);
4. stops the Worker and prints a summary. The exit code is 0 only if every step passed.

```sh
pnpm install
pnpm e2e                    # everything (about 30 s)
pnpm e2e -- --only=a        # one scenario: a | b
E2E_KEEP=1 pnpm e2e         # keep the temp dir (worker.log, fake homes, sources)
E2E_PORT=8799 pnpm e2e      # fixed port instead of a free one
```

Requirements: Node ≥ 22.18 (runs the `.ts` files directly), `curl`, `tar` and
`shasum` (macOS) or `sha256sum` (Linux) for the MCP shell steps. It uses `cf`
from `worker/node_modules` and never deploys anything.

## Isolation

Nothing touches your machine's real configuration:

- **Worker state and vars.** `cf dev` runs with `SHARESKILL_DEV_STATE_DIR` (its
  own D1/KV/R2/DO state) and `SHARESKILL_DEV_VARS_DIR` (its own `.dev.vars` with
  fresh random keys), both under a temp directory; see `worker/vite.config.ts`.
  Your `worker/.cloudflare/state` and `worker/.dev.vars` are not read or written.
  The company domain is `e2e.example.com`, set with `SHARESKILL_DEV_COMPANY_DOMAINS`
  (see `worker/cloudflare.config.ts`).
- **CLI.** Every `shareskill` process gets an environment built from scratch:
  `PATH`, a fake `HOME`, its own `SHARESKILL_HOME`, and `SHARESKILL_NO_BROWSER=1`.
  Variables such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `XDG_CONFIG_HOME` from
  your shell are never passed on. The first step checks, with `shareskill clients
  --json`, that every client directory and hook file resolves inside the fake
  HOME, and the run fails if the sample skill ever appears in your real
  `~/.claude/skills` or `~/.agents/skills`.
- **Browser.** The browser steps are scripted with `fetch` and a cookie jar
  (`Browser` in `lib/harness.ts`): the dev consent form at `/authorize`, the dev
  `/login` form, and the `/confirm/<token>` page (CSRF token + same-origin POST).
  Nothing opens a real browser.

## Scenario A: CLI only (`scenario-a-cli.ts`)

| Step | What happens |
|---|---|
| isolation | `clients --json` resolves every path inside the fake HOME |
| sign in | `login --no-browser` for alice and bob; the script reads the printed authorize URL, submits the dev consent form and follows the redirect to the CLI's loopback callback |
| A1 | alice publishes `e2e-sample-skill` (SKILL.md, `references/guide.md`, executable `scripts/hello.sh`) |
| A2 | bob's `search` finds nothing, `info` is `not_found` |
| A3 | alice `share --email bob --visibility people` (grants only apply while visibility is `people`) |
| A4 | bob `search`, `info` (SKILL.md between untrusted-content delimiters), `install --client claude-code --client codex`; files, executable bit and `.shareskill.json` marker checked in both folders |
| A5 | alice publishes v2 (adds `references/faq.md`) |
| A6 | bob `update --check` (diff shows the added file), then `update` |
| A7 | alice `share --visibility company`: the CLI prints the confirmation URL and polls; the script signs alice in and presses Confirm; the CLI retries and succeeds |
| A8 | bob `stats` (owns nothing, per-skill stats forbidden); alice `stats` shows 2 installs, by version and client |
| A9 | alice `transfer --to bob` (confirmed in the browser), bob `transfers` and `accept`; the id is unchanged |
| A10 | bob `delete --no-wait` (exit 3 with the URL), confirms, re-runs with `--confirmation`; his installed copies stay, `update --check` is empty |
| A11 | a skill with a fake GitHub token (built by concatenation) is blocked (exit 5, secret never printed), then `publish --ack <id>…` is confirmed in the browser and published |

## Scenario B: MCP (`scenario-b-mcp.ts`)

carol publishes a seed skill with the CLI (its SKILL.md tries to close the
untrusted block early), then gets an MCP token through the same OAuth flow (DCR +
PKCE + dev consent) and connects with `@modelcontextprotocol/sdk`'s
`StreamableHTTPClientTransport` (a 2025-era client, served statelessly). B9a and
B10 also connect with the v2 SDK (`@modelcontextprotocol/client`) pinned to
protocol 2026-07-28.

| Step | What happens |
|---|---|
| B1 | `initialize`: server name and instructions |
| B2 | `tools/list` has the 15 v1 tools plus `set_skill_listed` and `setup_shareskill`; `whoami` reports no elicitation |
| B3 | `search_skills` finds the seed |
| B4 | `get_skill`: preamble, `<untrusted-skill-content skill=… version=…>`, exactly one real closing tag, the forged one neutralized as `&lt;/…` |
| B5 | `use_skill_in_chat`: every text file in its own `<untrusted-skill-file path=…>` |
| B6 | `install_skill`, then its returned shell steps run **literally** in bash (`curl`, `shasum -a 256 -c`, `tar`, `mv` into `$SKILLS_DIR`); the files are checked against the manifest hashes, a tampered file fails the hash step, and the install shows up in `skill_stats` |
| B7 | `publish_skill` with inline files (text and `content_base64`, one executable) |
| B8 | `publish_skill {begin_upload}`, its two shell steps (tar with `<skill-dir>` filled in, `curl -X PUT`), then `finalize_upload` |
| B9a | a legacy client declaring elicitation gets no in-band prompt; then `share_skill … company` from a 2026-07-28 client that declares form elicitation: the server answers `input_required` (one elicitation + sealed `requestState`), the client accepts and retries, the skill becomes company-visible |
| B9b | the same from a client without elicitation: `confirmation_required` with a URL and next step; re-calling early fails; after the browser confirmation the re-call with `confirmation_id` succeeds |
| B10 | MCP Skills extension with `SkillsClient`: `skills/list` starts with the built-in `skill://<host>/_builtin/shareskill/SKILL.md` (read and verified, placeholders filled), then has carol's three skills as `skill://<host>/carol/<name>/SKILL.md`, `skills/get` and `resources/read` of SKILL.md and a reference file verify against the entry's digests; `set_skill_listed false` drops the seed from the list but it stays readable; `setup_shareskill client=claude-code` returns `~/.claude/skills/shareskill/SKILL.md` and the same SKILL.md |

## Files

```
run.ts              orchestration (build, start/stop the Worker, scenarios, summary)
scenario-a-cli.ts   scenario A
scenario-b-mcp.ts   scenario B
lib/harness.ts      steps/assertions, processes, startWorker(), Browser, CliUser
```

If a step fails the run keeps going with the next scenario, prints which steps
failed, and keeps the temp directory (`worker.log` has the Worker's output).
