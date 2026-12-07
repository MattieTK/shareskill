# shareskill v1: specification

shareskill is a private skill registry for one company. People in the company publish Agent Skills (a `SKILL.md` plus a folder of references and scripts), share them, find them and install them into their agent clients. Agents use shareskill through a **remote MCP server**, and each user's machine through the **`shareskill` CLI**.

This document is the contract between the components. If an implementation detail is not covered here, decide it inside your own component and record the decision in that component's README.

## 1. Decisions (fixed for v1)

- **One company per deployment.** Each company deploys shareskill into its own Cloudflare account. **Cloudflare Access** (an OIDC provider in front of the company IdP) decides who can sign in, which is anyone in the company.
- **No service-wide admin role over skills.** Each user maintains their own skills; anyone a skill is shared with can install it.
- **Admin panel.** Users listed in `ADMIN_EMAILS` see aggregate statistics only:
  - totals: users, skills, shares, installs
  - top publishers and top installers
  - top skills, listing only skills shared with the whole company
  - a redacted audit log

  Admins **never** see the content, names or descriptions of private skills or skills shared with specific people. (Anyone with direct access to the Cloudflare account can read D1 and R2 itself; document this caveat.)
- **Visibility:** `private` (owner only) | `people` (owner plus named emails) | `company` (everyone).
- **Sharing by email.** You can share with an email address whose owner has not signed up yet. That address must belong to one of the domains in `COMPANY_DOMAINS`. If the person has not signed up, an invite email is sent through the Cloudflare Email Service send binding. Invites are rate-limited per sender, and the email contains only the sharer's name and the skill name, never any content.
- **Deleting a skill** removes it from shareskill only. Copies already installed stay on users' machines. Every delete response and confirmation must say this.
- **Ownership transfer needs both sides.** The sender confirms (through MCP elicitation, or a confirmation URL when the client does not support elicitation), and the recipient explicitly accepts.
- **Auto-update is opt-in per installed skill** (set in the CLI lockfile) and never the default. Skills that are not set to auto-update only report that an update is available.
- **Every upload is scanned for secrets.** Findings block the publish by default. The user can override by explicitly acknowledging the finding IDs, which requires a confirmation (elicitation or confirmation URL).
- **Frontmatter is checked** against the Agent Skills spec (https://agentskills.io/specification).
- **Namespaced IDs:** `@handle/skill-name`.
- **Audit log** for every state-changing action.
- **Authors see install counts** for their skills (total, per version and per client).
- **Deferred to after v1:** publishing from CI, signing, semantic search (Vectorize), forks, ratings, and a web UI beyond the admin and confirmation pages.

## 2. Supported clients

| Client | MCP | Local install | Notes |
|---|---|---|---|
| Claude Code (CLI) | yes | yes, via CLI | SessionStart hook for update checks |
| Codex (CLI) | yes | yes, via CLI | |
| OpenCode (desktop) | yes | yes, via CLI | |
| Pi | yes (`~/.pi/agent/mcp.json`; verified 2026-12-07, contrary to the original assumption) | yes, via CLI | We also ship a `shareskill` skill that teaches the agent to use the CLI |
| ChatGPT app | yes (remote connector) | **no filesystem** | "Use in chat" mode: an MCP tool returns the skill's text files inline |

The CLI owns a table of each client's skill directories (user scope and project scope). Every path must be verified against that client's current documentation; do not guess.

## 3. Repository layout (pnpm workspace)

```
packages/core   @shareskill/core    Pure TypeScript with no runtime deps beyond the Web platform; runs in Workers and Node.
                                    Covers frontmatter parsing and validation, secret scanning, the bundle format
                                    (tar.gz read/write), manifest and sha256, namespace and handle rules, and shared
                                    API types (zod schemas).
worker          @shareskill/worker  Cloudflare Worker: OAuth provider + Access login, remote MCP server (v2 MCP SDK, §13),
                                    REST API for the CLI, signed bundle URLs, invite emails, admin panel,
                                    confirmation pages.
cli             @shareskill/cli     Node CLI `shareskill`: login (OAuth PKCE loopback), search/info/install/update/
                                    publish/share/transfer, multi-client install, lockfile, hooks.
docs/           this spec, plus ARCHITECTURE.md and SECURITY.md (written at the end)
```

Tooling: use the `cf` CLI (`cf dev`, `cf build`, `cf deploy`, `cf d1 …`). **Never use Wrangler.** The Worker is configured in `worker/cloudflare.config.ts` using `cf/config`. Use `cf cli search "<task>"` and `cf docs search "<question>"` to look up commands and the config API; do not chain `--help` calls.

## 4. Identity and auth

- **Users are identified by normalized email** (lowercased, trimmed), taken from the Access OIDC `email` claim. A user row is created on first login.
- **Handle** = the email local part, lowercased, with characters outside `[a-z0-9-]` replaced by `-`. On a collision, a numeric suffix is added (`jane-doe-2`). Handles are stored and never change.
- **OAuth.** `@cloudflare/workers-oauth-provider` is the OAuth 2.1 authorization server for both MCP clients and the CLI.
  - Its upstream identity is Cloudflare Access acting as an OIDC provider ("Access for SaaS" OIDC app). Config comes from env: `ACCESS_CLIENT_ID`, `ACCESS_CLIENT_SECRET`, `ACCESS_TOKEN_URL`, `ACCESS_AUTHORIZATION_URL`, `ACCESS_JWKS_URL`, `COOKIE_ENCRYPTION_KEY`.
  - Validate the id_token signature, iss, aud and exp against the JWKS.
  - Reject emails whose domain is not in `COMPANY_DOMAINS`.
- **Protected routes:** `/mcp` (Streamable HTTP) and `/api/v1/*`, with bearer tokens issued by the provider.
  - The CLI is a public client using PKCE and a loopback redirect (`http://127.0.0.1:<port>/callback`).
  - MCP clients use dynamic client registration.
- **Browser session.** Browser pages (`/admin`, `/confirm/:token`) use the same Access OIDC login and set a signed, encrypted, HttpOnly, Secure, SameSite=Lax session cookie.
- **Dev mode.** When `AUTH_MODE=dev`, used locally only, the upstream Access step is replaced by a simple form where you type an email (still checked against `COMPANY_DOMAINS`). Dev mode must refuse to run unless the request host is localhost/127.0.0.1 or a `*.ts.net` host, and it must be impossible to enable by accident in production (e.g. it also requires `DEV_AUTH_ACK=i-understand`).

## 5. Data model (D1)

Store all timestamps as ISO 8601 text. All IDs are random (ULID or UUIDv7) text.

```
users(id PK, email UNIQUE, handle UNIQUE, display_name, created_at, last_seen_at)

skills(id PK, owner_id FK users, name, namespace_handle,        -- full id = @namespace_handle/name
       description, visibility CHECK IN ('private','people','company'),
       latest_version INTEGER, created_at, updated_at, deleted_at NULL)
       UNIQUE(namespace_handle, name)
       -- namespace_handle stays the original owner's handle even after a transfer, so IDs stay stable

skill_versions(skill_id FK, version INTEGER, sha256, size_bytes, file_count,
       manifest_json,            -- [{path, sha256, size, executable}]
       frontmatter_json, r2_key, changelog, published_by FK users, created_at,
       PRIMARY KEY(skill_id, version))

grants(skill_id FK, email, granted_by FK users, created_at, PRIMARY KEY(skill_id, email))
       -- keyed by email, so sharing with someone not yet signed up needs no extra resolution step

invites(email PK, first_invited_at, last_sent_at, sent_count)

transfers(id PK, skill_id FK, from_user FK, to_email,
          status CHECK IN ('awaiting_sender','awaiting_recipient','accepted','declined','cancelled','expired'),
          created_at, updated_at, expires_at)

installs(user_id FK, skill_id FK, client, version, installed_at, last_seen_at,
         PRIMARY KEY(user_id, skill_id, client))

confirmations(token_hash PK, user_id FK, action, payload_json, created_at, expires_at, used_at NULL)

audit_log(id PK, at, actor_id FK, action, skill_id NULL, target_email NULL, detail_json)

skills_fts  FTS5(name, description, namespace_handle, content='skills', content_rowid=...)
            -- or an equivalent kept in sync by triggers
```

- **Visibility predicate**, for viewer V: `deleted_at IS NULL AND (owner_id = V.id OR visibility = 'company' OR (visibility = 'people' AND EXISTS grant WHERE email = V.email))`.
- **Visibility vs grants.** Changing visibility to `private` keeps the grant rows but they stop applying. Changing it to `people` makes them apply again.
- **Migrations** live in `worker/migrations/NNNN_*.sql` and are applied with `cf d1 migrations` (look up the exact command).

## 6. Bundle format and storage (R2)

- **Format.** A bundle is a gzipped POSIX ustar tar of the skill directory. `SKILL.md` is at the root, and all paths are relative. Rejected: symlinks, hardlinks, devices, absolute paths, and paths containing `..`.
- **Limits:** 5 MiB compressed, 20 MiB uncompressed, 500 files, 1 MiB per text file.
- **File types.** Text extensions on an allowlist (md, txt, json, yaml, yml, toml, py, sh, bash, js, mjs, cjs, ts, rb, go, rs, sql, csv, html, css, xml, ini, cfg, env.example, etc.) and common images (png, jpg, jpeg, gif, svg, webp). Anything else is rejected with a clear message.
- **Executable files** are allowed but flagged in the manifest and shown at install time.
- **Validation** is shared code in `@shareskill/core`: unpack, validate frontmatter, scan for secrets, build the manifest. It runs in the CLI before upload (to give fast feedback) and **authoritatively in the Worker**.
- **Storage key.** R2 key = `bundles/<skill_id>/<version>/<sha256>.tar.gz`. The stored bytes are the uploaded bytes after validation passes. `sha256` covers the stored bytes.
- **Signed URLs, not S3 credentials.** The Worker issues short-lived (5 minute) HMAC-signed URLs to its own endpoints, `/b/dl/<token>` and `/b/ul/<token>`, and streams to and from the R2 binding. The signing key comes from env `BUNDLE_URL_SIGNING_KEY`. Each token is bound to user, skill, version (or upload slot) and expiry. Upload tokens are single-use.

## 7. Frontmatter validation (Agent Skills spec)

Implement the current spec at https://agentskills.io/specification (fetch and follow it). At minimum:
- `name` is required: 1–64 characters, lowercase `[a-z0-9-]`, no leading or trailing hyphen, no `--`, and it must equal the skill's directory or bundle name.
- `description` is required: 1–1024 characters, non-empty.
- Optional fields: `license`, `compatibility` (≤500 characters), `metadata` (a string-to-string map), `allowed-tools`.
- Unknown top-level keys produce a warning, not an error.
- The YAML must parse, using a tiny YAML subset parser or a small dependency that works in Workers.

Results are `{errors[], warnings[]}`, each with a `code`, `message` and `path`.

## 8. Secret scanning

- **Detectors:** a rule set covering common providers (AWS keys, GCP service-account JSON, GitHub/GitLab tokens, Slack tokens and webhooks, Stripe, OpenAI/Anthropic keys, Cloudflare API tokens, npm tokens, private key PEM blocks, JWTs, generic `password=`/`secret=`/`token=` assignments with high-entropy values, and connection strings with embedded credentials). On top of that, an entropy check for long base64 or hex strings.
- **Configurable extras:** the env var `EXTRA_SECRET_PATTERNS` holds a JSON array of `{id, regex, description}` for company-internal token formats.
- **Findings** look like `{id (stable hash of rule+path+line), rule, path, line, preview (redacted), severity}`. A finding must never contain the full secret.
- **Allowlist marker:** a line comment `shareskill:allow-secret` on the same line suppresses a finding, and the suppression is noted in the audit log.

## 9. Worker surface

### 9.1 MCP tools (keep the list short; descriptions are concise)

| Tool | Purpose |
|---|---|
| `whoami` | email, handle, counts |
| `search_skills(query?, scope?: 'all'\|'mine'\|'shared_with_me'\|'company', limit?)` | results include id, description, author (handle and email), visibility, `access: 'owner'\|'shared_with_you'\|'company'`, latest_version, updated_at, and install count (owner only) |
| `get_skill(id, version?)` | metadata, frontmatter, manifest, SKILL.md text, version list. Content is wrapped in clear "untrusted skill content" delimiters |
| `use_skill_in_chat(id, version?)` | for clients without a filesystem (ChatGPT): returns all text files inline, within a size cap, with delimiters and instructions to treat them as reference material |
| `install_skill(id, version?, client)` | returns a signed download URL, sha256, the manifest, flags (executables, allowed-tools), and exact shell steps (`curl` + `tar` + verify) for agents with a shell. Records the install. Recommends the CLI when it is available |
| `publish_skill` | two ways in: (a) inline `files: [{path, content (utf-8) \| content_base64}]` for small skills (≤256 KiB total); or (b) `begin_upload` → returns a signed upload URL and shell steps → `finalize_upload(upload_id)`. Both run validation and the secret scan. If there are findings, it returns them and blocks. Re-publishing with `acknowledge_findings: [ids]` triggers a confirmation. Creates the skill (default visibility `private`) or a new version of an existing one |
| `share_skill(id, emails[]?, visibility?)` | adds grants and/or changes visibility. Changing to `company` requires a confirmation. Sends invites to emails that have not signed up |
| `unshare_skill(id, emails[])` | removes grants |
| `transfer_skill(id, to_email)` / `respond_to_transfer(transfer_id, accept: boolean)` / `list_transfers()` | ownership transfer |
| `delete_skill(id)` | requires confirmation. The response says installed copies are not removed |
| `check_updates(installed: [{id, version}])` | returns newer versions with changelog and a file-level diff summary |
| `skill_stats(id?)` | owner only: install counts by version and client |
| `setup_shareskill(client?: 'claude-code'\|'codex'\|'opencode'\|'pi'\|'other')` | read-only (§15): the shareskill skill's SKILL.md filled in for this server, the folder to save it in for that client (from the client table in `@shareskill/core`; `other`/omitted lists every client's folder plus `~/.agents/skills`), whether the client already gets it over MCP, how to install the CLI (`shareskill install-self-skill`), and a reminder to start a new session |

**Confirmation flow.**
1. If the client declared elicitation capability, use `elicitation/create` with a clear yes/no message.
2. Otherwise, create a `confirmations` row and return a URL `/confirm/<token>`. The user opens it in a browser; it is login-gated and the logged-in user must match. The page shows exactly what will happen, with Confirm/Cancel buttons (POST plus CSRF protection). The tool response tells the agent to ask the user to open the URL and then re-call with `confirmation_id`.
3. The action runs only once the confirmation is in the `used` state.

**Actions that need confirmation:** making a skill company-visible, delete, transfer (sender), and publishing despite acknowledged secret findings.

### 9.2 REST API for the CLI (`/api/v1`, bearer auth)

These endpoints mirror the MCP tools and use the same service layer. Request and response types are zod schemas in `@shareskill/core/api`.

```
GET  /api/v1/me
GET  /api/v1/skills?q=&scope=&limit=
GET  /api/v1/skills/:ns/:name                    (?version=)
POST /api/v1/skills/:ns/:name/download           → {url, sha256, version, manifest, flags}
POST /api/v1/uploads                             → {upload_id, url}
POST /api/v1/uploads/:id/finalize                {acknowledge_findings?, confirmation_id?, changelog?, visibility?}
                                                 → {skill, version} | {findings} | {confirmation_required}
POST /api/v1/skills/:ns/:name/share              {emails?, visibility?, confirmation_id?}
POST /api/v1/skills/:ns/:name/unshare            {emails}
DELETE /api/v1/skills/:ns/:name                  {confirmation_id?}
POST /api/v1/skills/:ns/:name/transfer           {to_email, confirmation_id?}
GET  /api/v1/transfers
POST /api/v1/transfers/:id                       {accept: boolean}
POST /api/v1/updates                             {installed:[{id,version}]} → {updates:[...]}
POST /api/v1/installs                            {id, version, client}   (records install/heartbeat)
GET  /api/v1/skills/:ns/:name/stats
GET  /api/v1/confirmations/:id                   → status (for CLI polling)
```

The URL path uses `:ns` = the handle without the `@`. Errors are `{error: {code, message, details?}}` with the appropriate HTTP status.

### 9.3 Browser pages

- `/admin`: gated by `ADMIN_EMAILS`. Plain server-rendered HTML with no external scripts; inline CSS with a dark-mode-aware palette.
- `/confirm/:token`.
- `/`: a minimal landing page explaining how to connect MCP clients and install the CLI.

### 9.4 Email

- **Binding:** Cloudflare Email Service send binding (look up the current `cf/config` binding and API). Sender address from env `INVITE_FROM`.
- **Rules:** send only to `COMPANY_DOMAINS` addresses. At most one invite per recipient email per 24 h, and at most 50 invites per sender per day.
- **Contents:** plain text plus simple HTML. Says "<sharer name> shared the skill <name> with you on shareskill", followed by how to connect.

## 10. CLI (`shareskill`)

- **Config:** `~/.shareskill/config.json` holds the server URL and tokens (file mode 0600; use the OS keychain if that is simple, otherwise the file).
- **Lockfile:** `~/.shareskill/shareskill.lock.json` holds `{skills: {"@ns/name": {version, sha256, autoUpdate, installs: [{client, scope, path}] }}}`.
- **Commands:**
  ```
  login [--server URL]
  logout
  whoami
  search [query] [--mine|--shared|--company]
  info <id>
  install <id> [--client <c>...|--all-detected] [--project] [--version N] [--as <local-name>]
  uninstall <id> [--client ...]
  list
  update [<id>|--all] [--check]
  auto-update <id> on|off
  publish <dir> [--changelog ...] [--visibility ...] [--ack <finding-id>...]
  share <id> [--email ...] [--visibility private|people|company]
  unshare <id> --email ...
  transfer <id> --to <email>
  transfers
  accept|decline <transfer-id>
  delete <id>
  stats [<id>]
  clients                # detected clients and their skill directories
  hooks install|uninstall [--client ...]
  sync                   # quiet; for session-start hooks: auto-update opted-in skills, then print one line about other available updates
  ```
- **Install** downloads, verifies sha256, unpacks into a staging directory, then copies atomically into each target client's skill directory as `<name>/` (or `--as`). If a different skill with the same directory name already exists there, refuse and suggest `--as`, which also rewrites the frontmatter `name` of the local copy so it stays spec-valid. Before installing, it prints any flags (executables, allowed-tools).
- **Confirmations:** when the server returns `confirmation_required`, the CLI prints the URL, opens the browser if possible, and polls `/api/v1/confirmations/:id`.
- **Bundled skill:** the CLI ships a `shareskill` skill (SKILL.md) that teaches agents (Pi especially) to use the CLI. `shareskill install-self-skill --client ...` installs it.

## 11. Configuration summary (Worker env)

**Bindings:**
- `DB` (D1)
- `BUNDLES` (R2)
- `OAUTH_KV` (KV, required by workers-oauth-provider)
- `MCP_OBJECT` (Durable Object for McpAgent; unused since v1.1 (§13.1), kept until a Durable Object migration removes it)
- `EMAIL` (send email)

**Vars:** `COMPANY_DOMAINS` (comma-separated), `ADMIN_EMAILS`, `INVITE_FROM`, `PUBLIC_URL`, `AUTH_MODE` (`access`|`dev`), `EXTRA_SECRET_PATTERNS`

**Secrets:** `ACCESS_*`, `COOKIE_ENCRYPTION_KEY`, `BUNDLE_URL_SIGNING_KEY`

Provide `.dev.vars.example`. Never commit real secrets.

## 12. Quality bar

- TypeScript strict. Each package has `typecheck` and `test` scripts that pass.
- **Tests:**
  - unit tests for core (validators, scanner, tar)
  - Worker tests for the service layer, authorization (visibility predicate, owner-only actions), and the confirmation flow
  - CLI tests for the lockfile, client path resolution (with a fake home directory) and install
- **Security invariants (tests must cover these):**
  - no endpoint returns a skill the viewer cannot see
  - admin endpoints never return names or content of non-company skills
  - upload and download tokens are bound to user, skill and version, and expire
  - path traversal in bundles is rejected
  - secret findings never include full secret values

## 13. v1.1: Skills over MCP (SEP-2640) and the move to the v2 MCP SDK

Goal: a colleague who connects only the MCP server, with no CLI, gets the skills shared with them as native skills in clients that support the MCP Skills extension. Today that is Claude Code and claude.ai (beta) and OpenCode (experimental flag); ChatGPT, Codex and Pi don't support it yet (as of 2026-12-07; see `worker/src/web/onboarding/clients.ts` for per-client status and sources). The CLI install path stays as it is for every other client and for offline use.

Normative references:
- the extension spec: https://skills.extensions.modelcontextprotocol.io/specification/beta/skills
- SEP-2640: https://modelcontextprotocol.io/seps/2640-skills-extension

Read them; where this section disagrees with them, they win. Record any deviation in `worker/README.md`.

### 13.1 Transport and SDK
- **Replace McpAgent** (`agents/mcp` and `@modelcontextprotocol/sdk` 1.x) with `@modelcontextprotocol/server` 2.4.0 (already a dependency).
  - Use its Workers/fetch handler (`createMcpHandler`), mounted at `/mcp` behind `@cloudflare/workers-oauth-provider` exactly as today. Same auth props and same per-call user reload.
  - Use `validators/cf-worker` for JSON Schema; Workers forbid `new Function`.
- **Protocol eras.** The server must serve both the stateless `2026-07-28` revision and legacy clients (the SDK classifies the inbound era). Both the MCP SDK clients used in tests and today's Claude Code must keep working.
- **Confirmations (§9.1).** Re-implement `ToolContext.confirm`/`canElicit`:
  - For modern-era clients that declare elicitation, use the SDK's multi-round-trip flow: `inputRequired` with an elicitation request, and `requestState` sealed with `createRequestStateCodec` (HMAC). Bind the `requestState` to the user id. Derive its key from `COOKIE_ENCRYPTION_KEY` with an HKDF info label, or add a new secret, and document which.
  - For legacy clients, use elicitation if the SDK still supports it statelessly. Otherwise `canElicit` is false and the existing `/confirm/<token>` URL fallback applies.
  - No action that needs confirmation may ever skip it.
- **The `SkillshareMcp` Durable Object.** (The class keeps this legacy, pre-rename name: renaming a deployed DO class needs a migration, like deleting it.)
  - If nothing uses it any more, stop routing to it, but keep the class exported as a minimal stub and keep the binding in this release. Deleting a DO class needs a separate migration; that is a follow-up, so note it in the README.
  - Don't change `cloudflare.config.ts` beyond what's necessary.
- **Tool definitions.** All 15 existing tools keep their names, schemas and behaviour; tools stay written against our own `defineTool` (`src/mcp/tool.ts`).
  - Extend `ToolDefinition` with an optional `meta?: Record<string, unknown>`, passed through as the tool's `_meta`. MCP Apps uses `_meta.ui.resourceUri` and `_meta.ui.visibility`.
  - Add a small registry for static resources, `src/mcp/resources/index.ts`, exporting `resources: ResourceDefinition[]` with `{uri, name, description?, mimeType, _meta?, read(ctx) → contents}`, so the MCP Apps UI resource can be registered without touching the server wiring.

### 13.2 Skills extension
- **Capability.** Declare `io.modelcontextprotocol/skills` using the SDK's `@modelcontextprotocol/server/ext/skills` (`SkillsExtension` with a custom source). Every source callback runs with the signed-in user's context.
- **URIs.** `skill://<host>/<handle>/<name>/<path>`, where `<host>` is the hostname of PUBLIC_URL (e.g. `skill://shareskill.example.com/alice/deploy-checklist/SKILL.md`). The final skill-path segment is the frontmatter `name`; our skill names already equal it.
- **Only the latest version** is served. `resources` in each entry is the version's manifest: `{uri, digest: "sha256:<hex>", size}` per file. `frontmatter` is the stored frontmatter verbatim.
  - Put shareskill-specific data in `_meta` under `io.shareskill/`: `id` (`@handle/name`), `version`, `author_handle`, `access` (`owner` | `shared_with_you` | `company`) and `updated_at`.
- **What is listed (`skills/list`) for a viewer: their MCP skill list.**
  - **By default:** the viewer's own live skills, plus live skills with visibility `people` that grant the viewer's email.
  - **Company-wide skills** owned by others appear only after the viewer adds them.
  - **The viewer can also hide** a skill that would be listed by default.
  - Store these choices in a new table: migration `0002`, `skill_list_prefs(user_id, skill_id, state CHECK (state IN ('added','hidden')), updated_at, PRIMARY KEY (user_id, skill_id))`.
  - Listed = `(default AND state IS NOT 'hidden') OR state = 'added'`, always intersected with the visibility predicate. A pref on a skill that is no longer visible has no effect, and nothing about that skill leaks.
- **Reads.** `skills/get`, `resources/read` (and `resources/directory/read` if `directoryRead` is enabled) must serve any skill the viewer can **see** (`VISIBLE_TO_VIEWER`), not only listed ones. An invisible or deleted skill gives the same not-found error as a nonexistent one.
- **Content.**
  - Files come from the version's R2 bundle. Unpack it with `@shareskill/core` and check each file's sha256 against the manifest.
  - Cache the unpacked files by content hash with the Cache API (or similar), and never across users' authorization: authorization is checked before any cache lookup.
- **Caching hints.** `cacheScope: "private"`, `ttlMs` 60 000 for lists, and longer for content addressed by digest.
- **Limits.** The extension says ≤512 files and ≤16 MiB per skill.
  - Our limits are 500 files and 20 MiB uncompressed. Lower the uncompressed limit to 16 MiB in `@shareskill/core` (`maxUncompressedBytes`) and update its tests.
  - Existing published skills over 16 MiB (there are none in practice) are listed with `resources: "dynamic"`, or left out with a log line; pick one and document it.
- **Usage counting.**
  - Record the first read of a version's `SKILL.md` per user in a new table `skill_uses(user_id, skill_id, version, first_at, PRIMARY KEY(user_id, skill_id, version))`, also in migration `0002`. Don't record reads by the owner.
  - `skill_stats` and `GET /api/v1/skills/:ns/:name/stats` gain `mcp_users` (distinct users) and `mcp_users_by_version`. Update the zod schemas in `@shareskill/core/api`.
- **Tool and REST for the list.**
  - New tool `set_skill_listed(id, listed: boolean)`, visible to the model. Its description says it controls whether the skill appears in the user's MCP skill list.
  - New REST endpoint `PUT /api/v1/skills/:ns/:name/listed {listed}`.
  - `search_skills` and `get_skill` results gain `listed: boolean` for the viewer.
- **Audit.** `skill.list_pref_changed` is a user preference. Record it in the audit log as a non-sensitive action, but don't include it in admin aggregates beyond counts.
- **Security.**
  - Content served through the extension is skill content: the spec requires hosts to treat it as untrusted.
  - Our publish-time secret scanning and frontmatter validation stay the gate.
  - Never serve a version whose bundle failed validation.

## 14. v1.1: the control panel (MCP Apps)

An MCP Apps UI ("View") that host clients render inline (claude.ai, Claude Desktop, ChatGPT, VS Code and others). It lets the user manage the settings that matter, rather than doing everything through tool calls.

Normative references:
- the spec: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- the SDK: `@modelcontextprotocol/ext-apps` 2.0.4, which needs the v2 SDK packages as peers

Terminal clients such as Claude Code won't render it; there, the tools remain the interface.

### 14.1 Server side (`worker/src/mcp/tools/panel/*`, `worker/src/mcp/resources/control-panel.ts`)
- **UI resource.** `ui://shareskill/control-panel`, mimeType `text/html;profile=mcp-app`. It is a single self-contained HTML document: all JS and CSS inlined, no external network, no fonts, no CDN.
  - Declare a CSP in the resource `_meta.ui` that allows no external domains (`connectDomains: []`, `resourceDomains: []`).
  - The HTML is built at Worker build time and imported as a string.
- **`open_control_panel`** (visible to the model and the app). Description: open shareskill's control panel to manage your skills, sharing and skill list.
  - `_meta.ui.resourceUri = "ui://shareskill/control-panel"`.
  - Returns the same snapshot as `panel_snapshot`, as `structuredContent`, plus a short text summary for hosts that don't render UIs.
- **`panel_snapshot`** (`_meta.ui.visibility: ["app"]`, read-only; hidden from the model) returns:
  - `me`: from `whoami`
  - `my_skills[]`: `{id, name, description, visibility, grants[], latest_version, updated_at, installs, mcp_users, listed}`
  - `available_skills[]`: skills shared with me or company-wide, not mine: `{id, name, description, author {handle, display_name}, access, latest_version, listed, listed_by_default}`, capped at 200 with a `truncated` flag
  - `transfers`: `{incoming[], outgoing[]}`, with the same shapes as `list_transfers`
  - `limits`: e.g. `max_emails_per_share`, if any
- **Writes.** The View calls the existing tools: `share_skill`, `unshare_skill`, `transfer_skill`, `respond_to_transfer`, `delete_skill`, and the new `set_skill_listed`. There are no special panel-only write paths.
- **Confirmations.** They work exactly as they do for the model. When a tool returns `confirmation_required`, the View shows what will happen and a button that opens the confirmation URL through the host (`app.openLink`). It then re-calls the tool with `confirmation_id` once the user says they're done, or polls `panel_snapshot`.
  - The panel never weakens confirmations.
  - App-only visibility is a UX choice, **not** a security boundary: the server treats panel calls exactly like model calls.

### 14.2 The View (`panel/` workspace package, `@shareskill/panel`)
- **Build.** Vite, producing one inlined HTML file (`vite-plugin-singlefile` or equivalent) at `panel/dist/control-panel.html`.
  - The Worker imports it as text, using Vite's `?raw` import from the built file.
  - The root build builds panel before worker. Root `pnpm typecheck` and `pnpm test` include it.
- **Stack.** `@modelcontextprotocol/ext-apps` (the `App` class). The UI framework is your choice; keep the bundle small (target < 150 KB gzipped).
  - Follow host theming through the host style variables (`useHostStyles`, or the equivalent without React), and work in light and dark and at narrow widths (≥ 320 px).
- **Sections.**
  1. **My skills.** A visibility control per skill (private / specific people / company). The people editor adds and removes emails, and shows that invites go to people who haven't signed up. Also shows installs and MCP users, plus delete and transfer. The delete UI must state that copies already installed on machines are not removed.
  2. **My skill list.** The skills available to me, with a toggle for whether each appears in my MCP skill list, marked "default" or "added", and a filter box.
  3. **Transfers.** Accept or decline incoming transfers, and see outgoing ones.
- **States and safety.** Clear loading, empty and error states. Every write shows its result, or the error message from `{error:{code,message}}`.
  - Untrusted text (skill names, descriptions, emails) is rendered as text, never as HTML.
- **Tests.** Unit tests for the View's state logic. Manual or automated rendering through the ext-apps `basic-host` example against `cf dev` is the integration check.

### 14.3 Not in scope
- Changing auto-update settings: they live in each machine's CLI lockfile, not on the server.
- Admin aggregates in the panel: admin stays at `/admin`.

## 15. v1.2: onboarding home, account page and the shareskill skill

- **Navigation.** Signed-in pages share a header with two main screens: **Get started** (`/`) and **Account** (`/account`). There is also an **Admin** link for `ADMIN_EMAILS` and a sign-out button.
  - Signed out, `/` shows a short introduction and a **Sign in** button. In Access for SaaS mode the button goes to `/login?return_to=/`. In Managed OAuth (edge) mode, Access has already signed the user in.
- **Get started (`/`).** Onboarding tailored to the user's harness. There is a tab (or segmented control) per client from `worker/src/web/onboarding/clients.ts`: Claude Code, Claude (claude.ai and Desktop), Codex, OpenCode, Pi and ChatGPT.
  - Each tab shows numbered steps with copyable commands and config. The real MCP URL and origin are filled in, and each tab says what the user gets there: skills over MCP, the control panel, CLI installs.
  - The page also has a **generic prompt** to paste into any agent. It tells the agent to connect the MCP server, have the user sign in, and call `setup_shareskill` to install the shareskill skill.
  - It also covers installing the CLI, and offers a download of the shareskill skill (`/skills/shareskill/SKILL.md`, which needs a signed-in session).
  - Remember the selected tab per browser, in `localStorage` wrapped in try/catch.
- **Account (`/account`).**
  - The profile: email, handle, display name, admin badge, sign-in mode.
  - Counts: skills owned, shared with me, company skills, installs and MCP users.
  - The **control panel** (the §14 View), embedded and hosted by the page itself. This gives terminal-only users (Claude Code, Codex) the same controls in the browser.
  - The page acts as a minimal MCP Apps host: a sandboxed iframe (`sandbox="allow-scripts"`, no `allow-same-origin`, panel HTML via `srcdoc`), plus a bridge that forwards the View's tool calls to `POST /account/tools/call`.
  - That endpoint requires the browser session (or Access edge identity), a same-origin POST and a CSRF token bound to the session. It accepts only an allowlist of tools: `panel_snapshot`, `share_skill`, `unshare_skill`, `set_skill_listed`, `transfer_skill`, `respond_to_transfer`, `list_transfers` and `delete_skill`.
  - It runs those tools' handlers with the same ToolContext as MCP (no elicitation, so confirmations use the URL flow). **Nothing a browser call does may skip a confirmation**, and the iframe gets no other capability.
- **The shareskill skill.**
  - **Source.** A single file, `skills/shareskill/SKILL.md`, at the repo root. It uses `{{ORIGIN}}`/`{{MCP_URL}}` placeholders where it needs the server, and it is filled in when served.
  - **Content.** How to use shareskill from an agent: find, inspect, install and use colleagues' skills; publish, share, unshare, transfer and delete, only when the user asks. It covers both MCP tools (preferred when connected) and the CLI (`--json`), plus the rules on untrusted content and confirmations.
  - **Shipped four ways:**
    1. As a built-in entry in the skills extension listing, always listed, at `skill://<host>/_builtin/shareskill/SKILL.md`. `_builtin` can't collide with a handle, because handles are `[a-z0-9-]`. It is read-only, and its digest is computed when served.
    2. Through a new MCP tool `setup_shareskill(client?)`, which returns the filled SKILL.md and the exact folder to save it in for that client (from the CLI's client table), plus how to install the CLI. It is read-only.
    3. As `GET /skills/shareskill/SKILL.md` on the web (needs a session).
    4. By the CLI's `install-self-skill`, which bundles the same file at build time and fills the placeholders from the configured server.
- **Every guide is verified.** Each client's steps are checked against its current docs, and `sources` and `verifiedOn` are recorded for each.
