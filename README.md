# shareskill

A private registry for [Agent Skills](https://agentskills.io) (`SKILL.md` folders), run by one company in its own Cloudflare account. People publish skills, share them with specific colleagues or the whole company, and use them from their agents through a remote MCP server or the `shareskill` CLI.

- **Sign-in through Cloudflare Access.** Your Access policy decides who can use it. Sharing is limited to your company's email domains.
- **Each skill has one owner, who picks its visibility:** private, specific people, or the whole company. Sharing with someone who hasn't signed up yet sends them an invite email. Making a skill company-wide, deleting it, or transferring it to someone else needs the owner's explicit confirmation.
- **Skills over MCP.** In clients that support the MCP Skills extension (SEP-2640), connecting the MCP server is enough. Skills shared with you show up as native skills, always at the latest version.
- **Control panel.** An MCP Apps panel inside chat clients that can display one, for managing your skills, sharing, which skills appear in your clients, and ownership transfers.
- **CLI for everything else.** It installs skills into Claude Code, Codex, OpenCode and Pi on your machine, verifies every install against its hash, and checks for updates. Auto-update is opt-in per skill.
- **Safety checks.** Every upload is scanned for secrets and its frontmatter is validated. Skill content is always treated as untrusted. Every change is recorded in an audit log.
- **Admin page.** Admins see aggregate statistics only, never the content of private or individually shared skills.

[`docs/SPEC.md`](docs/SPEC.md) is the full specification.

## Repository layout

| Path | What it is |
|---|---|
| [`worker`](worker/README.md) | Cloudflare Worker: sign-in (OAuth 2.1 with Access as the identity provider), the MCP server, the REST API used by the CLI, invite emails, the admin and confirmation pages |
| [`cli`](cli/README.md) | The `shareskill` CLI |
| [`panel`](panel/README.md) | The MCP Apps control panel, built into the Worker |
| [`packages/core`](packages/core/README.md) | Shared code: bundle format, frontmatter validation, secret scanning, API schemas |
| [`scripts/e2e`](scripts/e2e/README.md) | End-to-end test of the Worker, CLI and MCP clients together |

## Install for your company

### What you need

- A Cloudflare account with:
  - Zero Trust (Access) connected to your identity provider. Access's one-time PIN option also works.
  - Your domain on Cloudflare DNS, onboarded to Email Service for sending. This is only needed for invite emails.
- Node.js 20 or later, and pnpm 10 or later.
- The `cf` CLI, signed in with `cf auth login`.

### 1. Clone and build

```sh
git clone https://github.com/MattieTK/shareskill.git
cd shareskill
pnpm install
pnpm build        # panel, then worker, then CLI
```

### 2. Create the Access application

You can integrate with Cloudflare Access in either of two ways:

- **Option A — Access for SaaS (OIDC):** `shareskill` runs its own OAuth 2.1 server and uses Access as the upstream OIDC identity provider. In the Cloudflare dashboard, go to Zero Trust → Access controls → Applications → Add an application → SaaS application, and choose OIDC:
  - Redirect URL: `https://<your-shareskill-host>/callback`
  - Turn on PKCE.
  - Scopes: `openid`, `email`, `profile`.
  - Policy: who may sign in, usually everyone in your company.
  - Copy the client ID, client secret, and the authorization, token and key (JWKS) endpoints.
- **Option B — Self-hosted Access app with Managed OAuth:** Cloudflare Access sits in front of the Worker (protecting all browser, MCP, and CLI requests at the edge with no Access bypass rules) and acts as the OAuth 2.0 server itself, forwarding a signed `Cf-Access-Jwt-Assertion` header that the Worker verifies on every request. In the Cloudflare dashboard, create a Self-hosted Access application for your Worker/domain:
  - Policy: who may sign in (for example, your company's email domain).
  - Under **Advanced settings**, turn on **Managed OAuth** with Dynamic Client Registration enabled (allow `localhost` and `127.0.0.1` on any port — Codex and other CLI clients use a random port — plus the redirect URIs of the web clients you use, such as `https://claude.ai/api/mcp/auth_callback` for claude.ai and ChatGPT's connector redirect URL).
  - Copy your team domain (`<team>.cloudflareaccess.com`) and the application's **AUD** tag. You do not need the `ACCESS_CLIENT_*` / `ACCESS_*_URL` secrets below — only `COOKIE_ENCRYPTION_KEY` and `BUNDLE_URL_SIGNING_KEY`.

### 3. Write the secrets file

Create `secrets.env` in the repository root. It is git-ignored; never commit it.

```sh
# Required for Option A (Access for SaaS OIDC); omit for Option B (Managed OAuth)
ACCESS_CLIENT_ID=...
ACCESS_CLIENT_SECRET=...
ACCESS_AUTHORIZATION_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<id>/authorization
ACCESS_TOKEN_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<id>/token
ACCESS_JWKS_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<id>/jwks
# Always required
COOKIE_ENCRYPTION_KEY=<output of: openssl rand -hex 32>
BUNDLE_URL_SIGNING_KEY=<output of: openssl rand -hex 32>
```

`COOKIE_ENCRYPTION_KEY` also signs in-chat confirmations, so rotating it cancels any that are pending.

### 4. Set your company settings

You can edit the `company` block in [`worker/cloudflare.config.ts`](worker/cloudflare.config.ts), or keep the settings out of git by exporting them before each deploy:

```sh
export SHARESKILL_COMPANY_DOMAINS=acme.com                   # who can sign in and receive shares (comma-separated)
export SHARESKILL_ADMIN_EMAILS=it-lead@acme.com              # who can open /admin (aggregates only)
export SHARESKILL_INVITE_FROM=shareskill@acme.com            # invite sender; its domain must be onboarded to Email Service
export SHARESKILL_PUBLIC_URL=https://shareskill.acme.com     # the https origin people will use
export SHARESKILL_DOMAIN=shareskill.acme.com                 # custom domain to attach (optional)
# export SHARESKILL_WORKER_NAME=skillshare                # only for deployments created before the rename (see step 5)
# Option B (Self-hosted Access app with Managed OAuth) only:
export SHARESKILL_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
export SHARESKILL_ACCESS_EDGE_AUD=<application-aud-tag>
```

If you use the environment variables, set them for **every** deploy. Without them, the deploy falls back to the `example.com` defaults in the config, and sign-in breaks.

`PUBLIC_URL` is also the OAuth resource identifier, so changing it later signs everyone out.

### 5. Deploy and migrate

```sh
cd worker
pnpm run deploy --secrets-file ../secrets.env   # builds the panel, then runs cf deploy
cf d1 list                                      # find the database ID of the "shareskill" D1 database
cf d1 migrations apply <DATABASE_ID>            # rerun after any deploy that adds a migration
```

The first deploy creates the D1 database, the R2 bucket and the KV namespace, and uploads the secrets. Later deploys don't need `--secrets-file` unless a secret changes.

The Worker is named `shareskill`, and the D1 database, R2 bucket and KV namespace that the first deploy creates are named after it. To deploy under another name, export `SHARESKILL_WORKER_NAME` (production deploys only).

> **Existing deployments created before the rename (Worker `skillshare`):** export `SHARESKILL_WORKER_NAME=skillshare` for every deploy. Without it, the next deploy creates a new `shareskill` Worker with new, empty D1/R2/KV resources instead of updating your existing one.

### 6. Check it

Open `https://<your-shareskill-host>/` and sign in. **Get started** (`/`) walks each person through connecting their agent (per-client steps with the real MCP URL, a prompt for any agent, the CLI and the shareskill skill). **Account** (`/account`) shows their profile and counts and embeds the control panel, so terminal-only users get the same controls in the browser. Admins can open `/admin`.

[`worker/README.md`](worker/README.md#deploying-for-a-company) has more detail on each step.

## Connect your agents

The MCP endpoint is `https://<your-shareskill-host>/mcp` (Streamable HTTP). Each client signs you in through Access the first time it connects.

| Client | Connect | What you get |
|---|---|---|
| Claude Code | `claude mcp add --transport http shareskill --scope user https://<host>/mcp`, then `claude mcp login shareskill` (or `/mcp`) | Tools. Shared skills appear natively as `shareskill:<skill>` (beta, v2.1.331+). The CLI puts skills on disk. |
| Claude (claude.ai, Desktop, mobile) | Customize → Connectors → Add → Add custom connector → `https://<host>/mcp` (Team/Enterprise: an Owner adds it under Organization settings first) | Tools and the control panel. Skills over MCP is in beta on claude.ai web. |
| Codex | `codex mcp add shareskill --url https://<host>/mcp` (or `[mcp_servers.shareskill]` in `~/.codex/config.toml`, then `codex mcp login shareskill`) | Tools. The CLI puts skills on disk. |
| OpenCode | `opencode mcp add shareskill --global --url https://<host>/mcp` (1.x: a `remote` entry under `mcp` in `~/.config/opencode/opencode.json`), then `opencode mcp auth shareskill` | Tools; skills over MCP on 2.4.2+ behind the `mcp_skills` flag. The CLI puts skills on disk. |
| Pi | `pi mcp add shareskill --url https://<host>/mcp`, then `pi mcp login shareskill` (Pi 1.5.0+ recommended) | Tools. The CLI puts skills on disk. |
| ChatGPT | Plugins → + → Add custom MCP server → `https://<host>/mcp`, OAuth (Business, Enterprise and Edu; web) | Tools and the control panel. Skills are read inline with `use_skill_in_chat`. |

Once signed in, the home page (`https://<host>/`) shows these steps for each client with your URL filled in, plus a prompt you can paste into any agent to set itself up. The Account page (`/account`) has the control panel in the browser.

### Install the CLI

```sh
pnpm --filter @shareskill/cli build   # → cli/dist/shareskill.mjs, a single file that needs Node ≥ 20.3
npm i -g ./cli                        # puts `shareskill` on PATH

shareskill login --server https://<your-shareskill-host>
shareskill search
shareskill install @handle/skill-name --all-detected   # into every agent detected on this machine
shareskill hooks install                               # check for updates when your agents start
shareskill install-self-skill                          # teach your agents to use the CLI
```

See [`cli/README.md`](cli/README.md) for every command, the skill folder each client uses, and how updates work.

## Develop

```sh
pnpm install
pnpm typecheck   # every package
pnpm test        # every package
pnpm e2e         # real Worker (cf dev, dev auth, localhost) + the built CLI + MCP clients
```

To run the Worker locally without Access, use dev auth. See [Local development](worker/README.md#local-development).

## Security notes

- **Cloudflare account access.** Anyone with access to the Cloudflare account can read D1 and R2 directly, including private skills. Restrict account membership accordingly.
- **Deleting a skill** removes it from shareskill only. Copies already installed on people's machines stay there.
- **The panel's restricted tools.** Hiding the panel-only tools from the model is a convenience, not a security boundary. The server applies the same authorization and confirmations to panel calls as to the model's calls.
