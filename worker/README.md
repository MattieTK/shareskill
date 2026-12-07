# @shareskill/worker

The shareskill Cloudflare Worker: the OAuth 2.1 authorization server (with
Cloudflare Access as the upstream identity provider), the remote MCP server at
`/mcp` (v2 MCP SDK, both protocol eras, MCP Skills extension), the REST API for
the CLI at `/api/v1`, and the browser pages. The
contract is [`docs/SPEC.md`](../docs/SPEC.md); this file records the
Worker-side decisions.

Tooling is the `cf` CLI with `cloudflare.config.ts` (`cf/config`) and Vite
(`@cloudflare/vite-plugin`). There is no Wrangler config; don't add one.

## Layout

```
cloudflare.config.ts      bindings, vars, secrets, DO export (mode-aware: production vs dev/test)
vite.config.ts            dev server: 0.0.0.0, *.ts.net allowed; SHARESKILL_DEV_STATE_DIR / SHARESKILL_DEV_VARS_DIR (e2e)
vitest.config.ts          Workers Vitest integration (@cloudflare/vitest-plugin)
migrations/0001_initial.sql   D1 schema (§5), FTS5 + sync triggers
migrations/0002_mcp_skill_list.sql   skill_list_prefs + skill_uses (§13.2)
.dev.vars.example         local secrets / overrides template

src/index.ts              entrypoint: picks the OAuth provider, exports the (stub) SkillshareMcp DO class
src/config.ts             typed access to vars (COMPANY_DOMAINS, ADMIN_EMAILS, …), email normalization
src/context.ts            AppContext {env, user, db} and User
src/db.ts                 D1 helpers (first/all/run/batch/stmt), newId (UUIDv7), nowIso, row types, VISIBLE_TO_VIEWER
src/audit.ts              audit(ctx, action, {skillId?, targetEmail?, detail?}) and auditStatement() for batches
src/errors.ts             AppError + {error:{code,message,details?}} format

src/auth/provider.ts      OAuthProvider options: apiHandlers /mcp + /api/v1, DCR, CIMD, resource
src/auth/access.ts        Access OIDC: authorize URL, code exchange, id_token verification (jose + JWKS)
src/auth/dev.ts           AUTH_MODE=dev and its safety rails
src/auth/users.ts         AuthProps, handle generation, upsertUserOnLogin, loadUser
src/auth/session.ts       encrypted browser session cookie, requireBrowserUser(), CSRF origin check
src/auth/crypto.ts        base64url, PKCE, AES-GCM sealing, sha256

src/web/app.ts            default handler (Hono): everything that isn't bearer-protected
src/web/auth-routes.ts    /authorize (consent), /callback, /login, /logout
src/web/html.ts           html`` templating with escaping, page(), security headers + CSP (script hashes)
src/web/layout.ts         signed-in shell: header nav (Get started / Account / Admin), sign out, shellResponse()
src/web/scripts.ts        the only page JavaScript: copy buttons + tabs, and the account page's MCP Apps host bridge
src/web/get-started.ts    home page rendering (signed out / Get started from onboarding/clients.ts)
src/web/onboarding/       clients.ts: per-client guides (data) + fillPlaceholders
src/web/routes/           home.ts (/, /skills/shareskill/SKILL.md), account.ts (/account, /account/tools/call),
                          admin.ts, confirm.ts, bundles.ts

src/api/app.ts            /api/v1 (Hono): bearer → AppContext middleware, error format
src/api/validate.ts       parseJson / parseQuery with zod → 400 invalid_request
src/api/routes/           one file per area; me.ts (GET /api/v1/me)

src/mcp/server.ts         /mcp: createMcpHandler + per-request McpServer (tools, resources, skills), builds ToolContext
src/mcp/confirm.ts        in-band confirmations: multi-round-trip elicitation + sealed requestState
src/mcp/skills.ts         MCP Skills extension: SkillSource, skill:// URIs, entries
src/mcp/agent.ts          SkillshareMcp: stub Durable Object kept for the binding (unused)
src/mcp/tool.ts           defineTool, ToolContext, jsonResult/textResult/errorResult
src/mcp/elicit.ts         ConfirmOutcome, ElicitationUnavailableError
src/mcp/resources/        static MCP resources registry (MCP Apps UI)
src/mcp/tools/            one file per tool; whoami.ts, skills/setup-shareskill.ts (the shareskill skill + folders per client)

src/services/             domain logic shared by tools and routes (see services/README.md); profile.ts,
                          shareskill-skill.ts (the built-in shareskill skill, filled for an origin)
test/                     Worker tests (run inside workerd)
```

## How requests flow

`src/index.ts` hands every request to `OAuthProvider`
(`@cloudflare/workers-oauth-provider` 1.x, combined role):

- `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`,
  `/oauth/token`, `/oauth/register`: served by the provider.
- `/mcp` and `/api/v1/*`: the provider requires a bearer token it issued, then
  calls our handler with the grant props `{userId, email, handle}` as `ctx.props`.
  `/mcp` is `mcpHandler` in `src/mcp/server.ts` (see "The MCP server" below).
- everything else: `src/web/app.ts`.

The OAuth **resource** (token audience) is the bare origin of `PUBLIC_URL`, so
one resource covers both `/mcp` and `/api/v1` and one token works on both.
With dev auth active it is the request's own origin instead (so localhost and
a `tailscale serve` URL both work). Clients don't need to send `resource`
(the CLI doesn't); the token is then issued for this resource.

The same origin is `AppContext.origin` (`serviceOrigin()` in
`src/auth/dev.ts`): every link a service hands out (signed `/b/dl` and `/b/ul`
URLs, `/confirm/<token>` URLs, invite links) is built from it, so under dev
auth a client on another port or on the tailnet gets links that work. REST
requests use the request's origin; MCP sessions use the origin recorded in the
grant props (`origin`, the resource the token was issued for). In production
both are always `PUBLIC_URL`'s origin.

### Sign-in

`GET /authorize` validates the OAuth request and shows a consent page (client
name, redirect host, a warning for loopback redirects). Consent is required
before going upstream because clients register themselves (DCR/CIMD) and could
otherwise ride an existing Access session. Allow:

- **Access mode**: redirect to the Access for SaaS OIDC app (state bound to the
  browser by the provider's `beginUpstream`, PKCE S256, nonce). Access returns
  to `GET /callback`, which exchanges the code, verifies the `id_token`
  (signature via the JWKS, `iss`, `aud` = our client id, `exp`, `nonce`),
  checks `COMPANY_DOMAINS`, upserts the user, completes the authorization and
  sets the browser session cookie.
- **Dev mode**: the consent page has an email field; the email is checked
  against `COMPANY_DOMAINS` and the authorization completes directly.

The user row is created on first login. Handle = email local part, lowercased,
`[^a-z0-9-]` → `-`, cut to 48 characters (`HANDLE_BASE_MAX_LENGTH`), with `-2`,
`-3`, … on collision; it never changes. Handles are at most 64 characters
(`HANDLE_MAX_LENGTH` in `@shareskill/core`), the single limit shared by core's
id parsing, the API schemas and the `users.handle` CHECK.

### Clients

- **MCP clients** use Dynamic Client Registration (`/oauth/register`) or a
  Client ID Metadata Document, then authorization code + PKCE.
- **The CLI** is a public client. It registers itself with DCR:

  ```http
  POST /oauth/register
  {"client_name":"shareskill CLI","redirect_uris":["http://127.0.0.1/callback"],
   "token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"]}
  ```

  and then authorizes with `redirect_uri=http://127.0.0.1:<any port>/callback`.
  The provider applies RFC 8252 loopback matching: the port is ignored, scheme,
  host, path and query must match the registered URI. Store `client_id` and the
  tokens; DCR registrations live 90 days and renew on use, so re-register on
  `invalid_client`. Tokens: `POST /oauth/token` (`grant_type=authorization_code`
  with `code_verifier`, or `refresh_token`). Access tokens last 1 hour, refresh
  tokens 30 days (rotating).

### Browser pages

`/login?return_to=/admin` uses the same upstream login (or the dev form) and
sets `__Host-shareskill-session`: AES-256-GCM sealed (key derived from
`COOKIE_ENCRYPTION_KEY` with HKDF), HttpOnly, Secure, SameSite=Lax, 12 h.
Signing in through `/authorize` sets it too. Gate a page with:

```ts
const auth = await requireBrowserUser(c.req.raw, c.env);
if (!auth.ok) return auth.response; // 302 to /login?return_to=… (GET) or 401
auth.user; auth.ctx;                 // AppContext for services
```

For POST forms also check `isSameOriginPost(request)` (and add a CSRF token for
state-changing confirmation pages).

In Managed OAuth (edge) mode `readSessionUser`/`requireBrowserUser` return the
user Access already verified (`Cf-Access-Jwt-Assertion`), so the same gates
work without our cookie.

### Home, Account and the embedded control panel (docs/SPEC.md §15)

Signed-in pages share one shell (`src/web/layout.ts`): the product name, **Get
started** (`/`) and **Account** (`/account`), **Admin** for `ADMIN_EMAILS`, who
is signed in, and Sign out (`POST /logout`, same-origin check).

| Route | What |
|---|---|
| `GET /` | Signed out: short intro and **Sign in** (`/login?return_to=/`). Signed in: Get started: the MCP URL, a client picker (one ARIA tab per `ClientGuide` in `src/web/onboarding/clients.ts`, choice kept in `localStorage["shareskill.client"]`, keyboard: ←/→/Home/End), the generic "any agent" prompt, the CLI, and the shareskill skill download. All guide strings go through `fillPlaceholders(text, serviceOrigin)` and are rendered as text (`` `code` `` spans only). |
| `GET /skills/shareskill/SKILL.md` | `shareskillSkillMarkdown(origin)` as `text/markdown; charset=utf-8`, `Content-Disposition: attachment; filename="SKILL.md"`. Session required (302 to `/login` otherwise). |
| `GET /account` | Profile (email, handle, display name, admin badge, sign-in mode), counts (`getProfile` + installs of / distinct MCP users across your skills), and the control panel. |
| `POST /account/tools/call` | `{name, arguments}` → the tool's `CallToolResult` JSON. The bridge's only way to the server. |

**Scripts and CSP.** Pages without JavaScript keep the strict default CSP
(`default-src 'none'`, no `script-src`). Pages that run script inline it and
list each script's `'sha256-…'` (`scriptHash()` in `html.ts`); there is no
`'unsafe-inline'` for scripts. `/account` additionally allows `connect-src
'self'` (the bridge's fetch) and the hash of the panel's own inline script:
a `srcdoc` iframe inherits the embedding page's CSP, so the panel runs under
this policy too (no network beyond this origin, no frames, `default-src
'none'` also stops it navigating itself elsewhere).

**The account page is a minimal MCP Apps host.** The panel
(`panel/dist/control-panel.html`, the same file served as
`ui://shareskill/control-panel`) is embedded unchanged as
`<iframe sandbox="allow-scripts" srcdoc="…">`: no `allow-same-origin`, so it
runs in an opaque origin and can't read this page, its cookies or the CSRF
token; no `allow-popups` or `allow-top-navigation`. `BRIDGE_SCRIPT`
(`src/web/scripts.ts`) answers the View's JSON-RPC over `postMessage`,
accepting messages only when `event.source` is that iframe's window and
`event.origin === "null"`:

- `ui/initialize` → host info, capabilities `{openLinks, serverTools, logging}`
  and host context (theme from `prefers-color-scheme`, pushed again with
  `ui/notifications/host-context-changed` when it changes);
- `ui/notifications/size-changed` → iframe height;
- `tools/call` → `POST /account/tools/call`; HTTP errors become `isError`
  results with `{error:{code,message}}` so the View shows them;
- `ui/open-link` → `window.open(url, "_blank", "noopener")`, only for
  same-origin `/confirm/…` pages or https URLs;
- `ping`, `notifications/message`; anything else → "method not found".

**`POST /account/tools/call` checks, in order:** a signed-in browser user
(`readSessionUser`: session cookie or Access edge identity; else 401), a
same-origin POST (`isSameOriginPost`; else 403), `Content-Type:
application/json` (else 415), and the `X-Shareskill-CSRF` header: the token
from `<meta name="shareskill-csrf">`, `<exp>.<HMAC>` keyed from
`COOKIE_ENCRYPTION_KEY` (`shareskill/account-csrf/v1`) over the user id, the
session cookie value (or `edge`) and a 12 h expiry, so it dies with the
session and can't be replayed by another user (else 403). Then an allowlist:
`panel_snapshot`, `share_skill`, `unshare_skill`, `set_skill_listed`,
`transfer_skill`, `respond_to_transfer`, `list_transfers`, `delete_skill`
(anything else, e.g. `publish_skill`, is 403). The arguments are validated
against the tool's own zod schema and the handler runs with
`urlConfirmationToolContext` (`src/mcp/tool-context.ts`): the ToolContext of an
MCP request without elicitation (`canElicit: false`, `confirm` throws
`ElicitationUnavailableError`). So company sharing, delete and transfer return
`confirmation_required` with a `/confirm/<token>` URL exactly as they do for
MCP clients; the panel opens it in a new tab and re-calls with
`confirmation_id`. Nothing the page does can skip a confirmation.

### Deleting and re-publishing

Delete is a soft delete: the row keeps its `@ns/name`, so nobody else can take
the id, and the R2 bundles of every version are removed. If the owner publishes
a skill with that name again, the row is **revived**: visibility `private`,
old grants dropped, versions continuing from the last number (v1, v2, delete,
then v3). The version rows from before the delete are dropped too, since their
bundles are gone; the audit log keeps the history. Installed copies on people's
machines are never touched.

### Audit actions

`AuditAction` in `src/audit.ts` is a closed union: `audit()`, `auditStatement()`
and `auditIf()` only accept listed names (raw SQL uses `auditActionSql()`), so
adding a new action means adding it there first.

## The MCP server (v1.1, docs/SPEC.md §13)

`/mcp` runs on `@modelcontextprotocol/server` 2.4 (`createMcpHandler`, the
fetch handler), behind the OAuth provider exactly as before. McpAgent, `agents`
and `@modelcontextprotocol/sdk` 1.x are gone from the Worker.

- **Per request, stateless.** Every HTTP request builds a fresh `McpServer`
  (`buildServer`) from the same factory for both protocol eras the SDK
  classifies. The user row is re-read from D1 once per request (every tool call
  is its own request), and `last_seen_at` is touched in the background. JSON
  Schema validation uses `validators/cf-worker` (no `new Function`).
- **Modern era (2026-07-28)**: per-request `_meta` envelope, `server/discover`.
- **Legacy era (2025-11-25 and older; today's Claude Code, `@modelcontextprotocol/sdk`
  1.x clients)**: the SDK's stateless fallback. `initialize` gets no
  `mcp-session-id`; GET/DELETE answer 405. Tools, resources and the skills
  methods work the same; there are no server→client requests.

### Confirmations

`ToolContext.confirm` / `canElicit` keep their interface (the tools didn't
change):

| Client | `canElicit` | What the user sees |
|---|---|---|
| 2026-07-28, request declares form elicitation | true | in-band prompt (multi-round-trip) |
| 2026-07-28 without elicitation | false | `/confirm/<token>` URL flow |
| any legacy-era client (even one declaring elicitation) | false | `/confirm/<token>` URL flow |

In-band (`src/mcp/confirm.ts`): the first `tools/call` round ends with an
`input_required` result: one form elicitation (key `confirm`) plus a
`requestState` sealed with the SDK's `createRequestStateCodec` (HMAC-SHA256,
15 min TTL, bound to the user id and the method). The client asks the user and
retries the same call with `inputResponses.confirm` and the state; the tool runs
again from the top and `confirm()` returns the answer only if the state
verifies and names this user, this tool, the sha256 of these exact arguments and
of this exact message. An answer without state, or with another call's state,
is asked again; another user's or a tampered state is rejected (`-32602`). So a
client can't answer a question the server didn't ask for this action. The state
is signed, not encrypted, and holds only the user id and hashes.

- **Key:** HKDF-SHA256 from `COOKIE_ENCRYPTION_KEY` (salt `shareskill`, info
  `shareskill/mcp-request-state/v1`). No new secret; rotating
  `COOKIE_ENCRYPTION_KEY` also invalidates pending in-band confirmations.
- Tools must confirm before any side effect that must not repeat (they already
  do: transfer creates its `awaiting_sender` row idempotently before asking).
- Within the 15-minute TTL the same client could replay an accepted round for
  the identical call (same user, tool, arguments). That repeats an action the
  user did confirm; it is not single-use like `confirmation_id`.
- Legacy elicitation (`elicitation/create` pushed on the call's SSE stream) is
  not possible statelessly: the answer would arrive as a new POST at a new
  server instance. Hence the URL flow for every legacy client, including
  Claude Code until it speaks 2026-07-28.

### Skills over MCP (SEP-2640)

`src/mcp/skills.ts` attaches the SDK's `SkillsExtension` (capability
`io.modelcontextprotocol/skills`) with a custom `SkillSource`; every callback
runs as the signed-in user.

- **URIs:** `skill://<host>/<handle>/<name>/<path>`, `<host>` = hostname of the
  service origin (PUBLIC_URL in production; the grant's origin under dev auth).
  Segments are percent-encoded (`references/space%20name.md`). Anything else
  (other host, dot segments, encoded slashes) is "not served".
- **Entries:** latest version only. `frontmatter` = the stored frontmatter
  verbatim; `resources` = the manifest (`sha256:<hex>`, size); `_meta`:
  `io.shareskill/id`, `io.shareskill/version`, `io.shareskill/author_handle`
  (current owner), `io.shareskill/access`, `io.shareskill/updated_at`.
- **`skills/list`** = the viewer's MCP skill list (`src/services/skill-list.ts`):
  own live skills + `people` skills granting the viewer's email by default;
  `skill_list_prefs.state` `added`/`hidden` changes that; always intersected
  with `VISIBLE_TO_VIEWER`. Paged by `@namespace/name`, 100 per page.
  `set_skill_listed` and `PUT /api/v1/skills/:ns/:name/listed` store the choice
  explicitly (`added`/`hidden` even when it equals the default, so it survives
  later visibility changes). `search_skills` / `get_skill` (and the REST
  equivalents) carry `listed`.
- **`skills/get`, `resources/read`:** any skill the viewer can see, listed or
  not. The visibility check runs first; invisible, deleted and unknown skills
  all give the SDK's standard not-found error. `resources/directory/read` is
  not enabled, and skill files are not in `resources/list`.
- **Content:** from the version's R2 bundle (bundle sha256 must match the
  version, every file must match the manifest, or nothing is served), unpacked
  with `@shareskill/core`. The unpacked bundle is cached with the Cache API
  under its content hash (one entry per version, 7 days); the key is only
  computed after authorization and a cached file is re-hashed before serving.
  Text files go out as `text` (BOM kept, so bytes and digest round-trip),
  images as `blob`.
- **Cache hints:** `cacheScope: "private"`, `ttlMs` 60 000 for lists and
  entries. Deviation: file reads also get 60 000, not longer: the SDK's
  `SkillsExtension` applies one `cacheHint` to all of its results, and our URIs
  are version-less (`…/SKILL.md` always means the latest version), so they are
  not content-addressed; a long TTL would serve stale files after a publish.
  The content-addressed part is our server-side cache above.
- **Limits:** publishing now caps bundles at 16 MiB uncompressed (core's
  `maxUncompressedBytes`), and 500 files (< 512). Bundles published earlier
  under the 20 MiB limit stay readable (`STORED_BUNDLE_READ_LIMITS` for
  downloads/installs); one over 512 files or 16 MiB is **left out** of the
  extension (not listed, not served by get/read) with a `console.warn`, and
  stays available through the tools and the CLI.
- **Usage:** the first `resources/read` of a version's `SKILL.md` per user is
  recorded in `skill_uses` (never the owner's). `skill_stats` / `GET …/stats`
  report `mcp_users` and `mcp_users_by_version`.
- **Audit:** `skill.list_pref_changed` (detail `{listed}`) is recorded but
  excluded from the admin panel's recent activity.
- **Built-in shareskill skill (docs/SPEC.md §15):**
  `skill://<host>/_builtin/shareskill/SKILL.md` leads the first page of every
  signed-in user's `skills/list` (also for users with no skills). Its content
  is `skills/shareskill/SKILL.md` (repo root, inlined at build time with
  `?raw`) with `{{ORIGIN}}`/`{{MCP_URL}}`/`{{HOST}}` filled from the service
  origin (`src/services/shareskill-skill.ts`, `shareskillSkillMarkdown(origin)`;
  the filler is `fillPlaceholders` in `@shareskill/core`). One resource, its
  `sha256` digest and size computed from the filled bytes (memoized per origin);
  `frontmatter` parsed from the filled file; `_meta` is just
  `{"io.shareskill/builtin": true}`. It is read-only, `skill_list_prefs` don't
  apply (`set_skill_listed` rejects `_builtin/...` as an invalid id), and its
  reads are not recorded in `skill_uses`. `_builtin` can't be a handle (handles
  are `[a-z0-9-]`), the regular resolver refuses that namespace outright, and
  nothing else under it resolves (`_builtin/<other>/…`, other files, other
  case): those give the same not-found error as any unknown skill. The same
  filled file is returned by the `setup_shareskill` tool and served at
  `GET /skills/shareskill/SKILL.md`.
- Clients must treat served content as untrusted (the server instructions say
  so); publish-time validation and secret scanning remain the gate.
- Known limitation: the stored frontmatter comes from core's YAML subset
  parser; a host that re-parses SKILL.md with full YAML 1.2 typing could see a
  different value for unusual scalars (e.g. an unquoted `1.0` inside
  `metadata`) and refuse that skill. Spec-conformant frontmatter (string
  values) matches.

### Durable Object

`SkillshareMcp` (binding `MCP_OBJECT`) is no longer routed to. The class is
kept as a stub that answers 410, and `cloudflare.config.ts` is unchanged, so
`cf deploy` keeps working. Removing it needs a Durable Object migration
(`deleted_classes: ["SkillshareMcp"]`) together with dropping the binding and
export; do that in a separate release.

The class name is a legacy of the product's old name (skillshare, renamed to
shareskill). It is deliberately not renamed: renaming a deployed Durable Object
class needs a `renamed_classes` migration, so it is left for the same release
that deletes it.

## Extension points

### Add an MCP tool

Create `src/mcp/tools/<name>.ts` and append it to `tools` in
`src/mcp/tools/index.ts`:

```ts
import { z } from "zod";
import { getSkill } from "../../services/skills.ts";
import { defineTool, jsonResult } from "../tool.ts";

export const getSkillTool = defineTool({
	name: "get_skill",
	description: "Metadata, manifest and SKILL.md of a skill you can see.",
	inputSchema: { id: z.string(), version: z.number().int().optional() },
	annotations: { readOnlyHint: true },
	async handler({ id, version }, ctx) {
		return jsonResult(await getSkill(ctx, { id, version }));
	},
});
```

`ctx` is a `ToolContext`: everything in `AppContext` (`env`, `user`, `db`) plus
`canElicit` (a 2026-07-28 request that declares form elicitation),
`confirm(message)` (asks in-band, resolves `"accept" | "decline"`, throws
`ElicitationUnavailableError` if it can't; see "Confirmations" above: on the
first round it ends the call with `input_required` and the handler runs again
on the retry) and `mcp` (`signal`, `requestId`). Thrown errors become
`isError` results with the REST error body. Optional `meta` becomes the tool's
`_meta` (MCP Apps). Static resources go in `src/mcp/resources/index.ts`.
The confirmation pattern for gated actions:

```ts
if (ctx.canElicit) {
	try {
		if ((await ctx.confirm(`Delete ${id}? Installed copies are not removed.`)) === "decline") return textResult("Cancelled.");
		return jsonResult(await deleteSkill(ctx, { id, confirmed: true }));
	} catch (error) {
		if (!(error instanceof ElicitationUnavailableError)) throw error;
	}
}
return jsonResult(await deleteSkill(ctx, { id, confirmation_id })); // URL flow
```

### Add a REST route

Request and response shapes are the zod schemas in `@shareskill/core/api`
(the CLI parses every response with them and fails on a mismatch). Services
return types aliased to those (`ShareSkillResult = ShareResult & {...}` etc.),
so the compiler catches drift, and `test/contract.test.ts` drives every
endpoint the CLI uses and parses the real responses with the core schemas.
Confirmation-gated endpoints answer **202** `{confirmation_required}`; a
confirmation cancelled in the browser makes the retry answer **200**
`{cancelled: true, message}` (`CancelledSchema`). Besides §9.2 there are
`GET /api/v1/stats` (`SkillStatsListResponse`, all skills you own),
`POST /api/v1/transfers/:id/cancel` (`CancelTransferResponse`, sender only) and,
from §13.2, `PUT /api/v1/skills/:ns/:name/listed` (`SetSkillListedRequest` →
`SetSkillListedResponse`).

Create `src/api/routes/<area>.ts` exporting a `Hono<ApiEnv>` with paths
relative to `/api/v1`, and append it to `apiRoutes` in
`src/api/routes/index.ts`:

```ts
import { Hono } from "hono";
import { parseJson } from "../validate.ts";
import type { ApiEnv } from "../app.ts";

export const sharing = new Hono<ApiEnv>();

sharing.post("/skills/:ns/:name/share", async (c) => {
	const body = await parseJson(c, ShareRequest); // zod schema from @shareskill/core/api
	return c.json(await shareSkill(c.var.ctx, { ns: c.req.param("ns"), name: c.req.param("name"), ...body }));
});
```

Auth is already done: `c.var.ctx` (AppContext) and `c.var.user`. Throw
`AppError`/`errors.*`; the app renders `{error: {code, message, details?}}`.

### Add a service

`src/services/<area>.ts`, plain functions
`async function name(ctx: AppContext, input: Input): Promise<Output>`. See
[`src/services/README.md`](src/services/README.md) for the rules (visibility
via `VISIBLE_TO_VIEWER`, audit every change, throw `AppError`, no HTTP/MCP
types).

### Add a browser page

Create `src/web/routes/<area>.ts` exporting a `Hono<WebEnv>`, list it in
`src/web/routes/index.ts`, gate with `requireBrowserUser()`. For a signed-in
page use `shellResponse({ title, nav: navFor(env, user, active), body })` from
`src/web/layout.ts` (header and navigation included); for a standalone page,
`page()`/`htmlResponse()` from `src/web/html.ts`. Render with `html```
(escapes everything not `SafeHtml`). If the page needs JavaScript, add it to
`src/web/scripts.ts` and pass it in `scripts: [...]`: it is inlined and
allowed by hash; never add `'unsafe-inline'`.

## Local development

```sh
pnpm install
cp .dev.vars.example .dev.vars        # DEV_AUTH_ACK, COOKIE_ENCRYPTION_KEY, …
pnpm db:migrate:local                 # cf d1 migrations apply <local id> --local
pnpm dev                              # cf dev → http://localhost:5173
```

`cf dev` evaluates `cloudflare.config.ts` in `development` mode, which sets
`AUTH_MODE=dev`, `PUBLIC_URL=http://localhost:5173`, and declares
`DEV_AUTH_ACK` so it's read from `.dev.vars`. Sign in on `/login` or through
any client by typing an email in `COMPANY_DOMAINS`.

`.dev.vars` only supplies **secrets** (values for bindings declared with
`bindings.secret()`); it cannot override the text vars in
`cloudflare.config.ts`. To override those locally, set `SHARESKILL_DEV_<VAR>`
in the environment of `cf dev` (read only in development mode, never at deploy):

```sh
SHARESKILL_DEV_COMPANY_DOMAINS=acme.com SHARESKILL_DEV_ADMIN_EMAILS=me@acme.com pnpm dev
```

Overridable: `COMPANY_DOMAINS`, `ADMIN_EMAILS`, `INVITE_FROM`, `PUBLIC_URL`,
`AUTH_MODE`, `EXTRA_SECRET_PATTERNS`.

Dev auth safety rails (all required, otherwise sign-in is refused, never
downgraded): `AUTH_MODE=dev` (never set in production mode),
`DEV_AUTH_ACK=i-understand` (declared only outside production, never deployed),
request host `localhost`/`127.0.0.1`/`::1`/`*.ts.net`, and a local or
`*.ts.net` `PUBLIC_URL`.

The dev server listens on `0.0.0.0`. Over the tailnet, OAuth needs https (the
provider only accepts `http` on loopback, and the `__Host-` cookies need a
secure origin), so expose it with `tailscale serve`:

```sh
tailscale serve --bg --https=8444 http://127.0.0.1:5173
# → https://<machine>.<tailnet>.ts.net:8444 ; remove with: tailscale serve --https=8444 off
```

Point an MCP client at `http://localhost:5173/mcp` (or the ts.net URL). Local
D1/KV/R2/DO state lives in `.cloudflare/state`; inspect it at
`/cdn-cgi/local/explorer`.

To try the real Access flow locally, run with `SHARESKILL_DEV_AUTH_MODE=access`,
put the `ACCESS_*` values in `.dev.vars`, and add
`http://localhost:5173/callback` as a redirect URL in the Access app.

`pnpm e2e` at the repo root runs the Worker this way against a throwaway state
directory (`SHARESKILL_DEV_STATE_DIR`) and `.dev.vars` (`SHARESKILL_DEV_VARS_DIR`);
see [`scripts/e2e/README.md`](../scripts/e2e/README.md).

### Resources in config: local vs deploy

`cloudflare.config.ts` is a function of the mode. Bindings without resource
IDs (`bindings.d1()`, `bindings.r2()`, `bindings.kv()`) are **provisioned
automatically by `cf deploy`** (named after the Worker; IDs are not written
back to the config; `--no-provision` makes that an error), and **simulated
locally** by `cf dev` and vitest under `.cloudflare/state`. To bind existing
resources, add `id` (D1, KV) or `name` (R2). Set `dev: { remote: true }` on a
binding to use the real resource during `cf dev`.

The D1 binding gets a fixed `id` (`00000000-0000-4000-8000-000000000001`)
only in dev/test mode, because `cf d1 migrations apply` accepts only database
IDs (not names or binding names); `db:migrate:local` targets that ID.

## Tests

```sh
pnpm test         # vitest run (inside workerd via @cloudflare/vitest-plugin)
pnpm typecheck    # cf workers types && tsc && tsc -p test
```

`vitest.config.ts` loads `cloudflare.config.ts` (`config: true`, mode `test`),
overrides vars/secrets with fixed test values, and passes the migrations as
`TEST_MIGRATIONS`; `test/setup.ts` applies them to each file's isolated D1.
Storage is isolated per test file and shared between tests in a file, so use
unique emails per test.

`test/helpers.ts`:

```ts
const { accessToken } = await signIn("jane@example.com");   // DCR + dev consent + PKCE + token
await apiFetch("/api/v1/me", accessToken);
const mcp = await McpTestSession.connect(accessToken, { elicitation: {} });
await mcp.callTool("whoami");
await fetchWithEnv({ AUTH_MODE: "access" }, "/login");     // same Worker, env overrides
```

Services can be tested directly with `createAppContext(env, user)` (links then
use `PUBLIC_URL`; pass an origin as the third argument to change that).
`McpTestSession` is a raw legacy-era client; `v2Client(token, {answer})` is the
v2 SDK client pinned to 2026-07-28 that answers elicitations (multi-round-trip
is fulfilled automatically; `autoFulfill: false` for manual rounds).
`test/mcp.test.ts` shows in-band confirmations, the requestState checks and how
to register a test-only tool; `test/skills-mcp.test.ts` drives the Skills
extension with `SkillsClient`;
`test/access.test.ts` simulates Access by stubbing `fetch`.

## Deploying for a company

1. **Configure.** Edit the `company` block in `cloudflare.config.ts`:
   `COMPANY_DOMAINS`, `ADMIN_EMAILS`, `INVITE_FROM`, `PUBLIC_URL` (the https
   origin users will use, e.g. a custom domain; add it under `worker.domains`
   or use the workers.dev URL). `PUBLIC_URL` is the OAuth resource: changing it
   later signs everyone out.
2. **Access for SaaS app.** Zero Trust → Access controls → Applications →
   SaaS application → OIDC. Redirect URL: `<PUBLIC_URL>/callback`. Enable PKCE.
   Scopes: `openid`, `email`, `profile`. Add a policy for who may sign in
   (the company). Copy Client ID, Client secret, Authorization endpoint, Token
   endpoint and Key (JWKS) endpoint.
3. **Email Service.** Onboard the domain of `INVITE_FROM` for sending
   (Email Service needs the domain on Cloudflare DNS).
4. **Secrets.** Create a git-ignored file, e.g. `secrets.env`:

   ```
   ACCESS_CLIENT_ID=…
   ACCESS_CLIENT_SECRET=…
   ACCESS_AUTHORIZATION_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<id>/authorization
   ACCESS_TOKEN_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<id>/token
   ACCESS_JWKS_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<id>/jwks
   COOKIE_ENCRYPTION_KEY=<openssl rand -hex 32>
   BUNDLE_URL_SIGNING_KEY=<openssl rand -hex 32>
   ```

   Never put `DEV_AUTH_ACK` in it.
5. **Deploy.** `cf auth login`, then `pnpm run deploy --secrets-file secrets.env`
   (builds the control panel first; a bare `cf deploy` needs `pnpm build:panel`
   from the repo root beforehand, since the Worker embeds `panel/dist`).
   This provisions D1, R2 and KV for bindings without IDs, creates the
   `SkillshareMcp` Durable Object namespace (SQLite; unused since v1.1, see
   "Durable Object") and uploads the secrets.
   Later secret changes: `cf workers secrets update` (or redeploy with
   `--secrets-file`).
   The Worker is named `shareskill` (and so are the auto-provisioned D1, R2
   and KV, which take the Worker's name). `SHARESKILL_WORKER_NAME` overrides
   the name for production builds and deploys only (see `workerName` in
   `cloudflare.config.ts`). **A deployment created before the rename, as
   Worker `skillshare`, must set `SHARESKILL_WORKER_NAME=skillshare` on every
   deploy**; otherwise `cf deploy` creates a new `shareskill` Worker with new,
   empty D1/R2/KV. The Durable Object class keeps its legacy name
   `SkillshareMcp` (see "Durable Object").
6. **Migrate D1.** Find the database ID with `cf d1 list`, then
   `pnpm db:migrate:remote <DATABASE_ID>` (that is
   `cf d1 migrations apply <DATABASE_ID>`, which targets the remote database by
   default). Run it after every deploy that adds a migration. To migrate before
   the first deploy instead, `cf d1 create` the database and put its `id` in the
   production branch of the D1 binding.
7. **Connect.** Open `PUBLIC_URL`, follow the landing page for MCP clients and
   the CLI.

Caveat (§1): anyone with access to the Cloudflare account can read D1 and R2
directly, including private skills.
