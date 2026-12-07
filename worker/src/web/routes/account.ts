import panelHtml from "../../../../panel/dist/control-panel.html?raw";
import { Hono } from "hono";
import { getAccessEdgeUser } from "../../auth/access-edge.ts";
import { base64UrlEncode, timingSafeEqual } from "../../auth/crypto.ts";
import { serviceOrigin } from "../../auth/dev.ts";
import { cookieSecret, isSameOriginPost, readCookie, readSessionUser, requireBrowserUser, SESSION_COOKIE } from "../../auth/session.ts";
import { createAppContext, type AppContext, type User } from "../../context.ts";
import { first } from "../../db.ts";
import { errorBody } from "../../errors.ts";
import { runToolHandler, urlConfirmationToolContext } from "../../mcp/tool-context.ts";
import { tools } from "../../mcp/tools/index.ts";
import { getProfile, type Profile } from "../../services/profile.ts";
import type { WebEnv } from "../app.ts";
import { html, scriptHash, type SafeHtml } from "../html.ts";
import { navFor, scriptTag, shellResponse, signInMode, SIGN_IN_MODE_LABEL, type SignInMode } from "../layout.ts";
import { BRIDGE_SCRIPT, PAGE_SCRIPT } from "../scripts.ts";

/**
 * /account (docs/SPEC.md §15): profile, counts, and the control panel (§14)
 * embedded in a sandboxed iframe, with this page as a minimal MCP Apps host
 * (BRIDGE_SCRIPT in src/web/scripts.ts).
 *
 *   GET  /account              the page (browser session or Access edge identity)
 *   POST /account/tools/call   {name, arguments} → CallToolResult JSON
 *
 * The tools endpoint is what the iframe's tool calls reach, through the
 * bridge. It requires a signed-in browser user, a same-origin POST, a JSON
 * body and the `X-Shareskill-CSRF` token rendered into the page (HMAC bound to
 * the user and the session cookie, or to the user in edge mode, and expiring
 * with the session). Only the control panel's tools are allowed, and they run
 * with the same ToolContext as an MCP client without elicitation, so actions
 * that need confirmation always return a `/confirm/<token>` URL.
 */
export const account = new Hono<WebEnv>();

export const ACCOUNT_TOOLS = new Set([
	"panel_snapshot",
	"share_skill",
	"unshare_skill",
	"set_skill_listed",
	"transfer_skill",
	"respond_to_transfer",
	"list_transfers",
	"delete_skill",
]);

export const CSRF_HEADER = "X-Shareskill-CSRF";
const CSRF_TTL_SECONDS = 12 * 60 * 60;
const MAX_BODY_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// CSRF token: `<exp>.<HMAC(user, session binding, exp)>`

const encoder = new TextEncoder();

/** What the token is bound to besides the user: the session cookie itself, or "edge" for Access edge sign-in. */
function sessionBinding(request: Request): string {
	if (getAccessEdgeUser(request)) return "edge";
	return `cookie:${readCookie(request, SESSION_COOKIE) ?? ""}`;
}

async function csrfMac(env: Env, user: User, binding: string, exp: number): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(`shareskill/account-csrf/v1:${cookieSecret(env)}`),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return base64UrlEncode(await crypto.subtle.sign("HMAC", key, encoder.encode(`${user.id}\n${binding}\n${exp}`)));
}

export async function accountCsrfToken(env: Env, request: Request, user: User): Promise<string> {
	const exp = Math.floor(Date.now() / 1000) + CSRF_TTL_SECONDS;
	return `${exp}.${await csrfMac(env, user, sessionBinding(request), exp)}`;
}

async function verifyCsrf(env: Env, request: Request, user: User, token: string | null): Promise<boolean> {
	if (!token) return false;
	const dot = token.indexOf(".");
	const exp = Number(token.slice(0, dot));
	if (dot <= 0 || !Number.isSafeInteger(exp) || exp * 1000 < Date.now()) return false;
	return timingSafeEqual(token.slice(dot + 1), await csrfMac(env, user, sessionBinding(request), exp));
}

// ---------------------------------------------------------------------------
// The control panel's inline script(s): the srcdoc iframe inherits this page's
// CSP, so each is allowed by hash.

let panelHashes: Promise<string[]> | undefined;

function panelScriptHashes(): Promise<string[]> {
	panelHashes ??= Promise.all(
		[...panelHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => scriptHash(match[1] ?? "")),
	);
	return panelHashes;
}

// ---------------------------------------------------------------------------
// GET /account

interface Reach {
	/** Installs (user × client) of the skills you own. */
	installs_of_mine: number;
	/** Distinct colleagues who read one of your skills over MCP. */
	mcp_users: number;
}

async function ownerReach(ctx: AppContext): Promise<Reach> {
	const row = await first<Reach>(
		ctx.db,
		`SELECT
  (SELECT COUNT(*) FROM installs i JOIN skills s ON s.id = i.skill_id WHERE s.owner_id = ?1 AND s.deleted_at IS NULL) AS installs_of_mine,
  (SELECT COUNT(DISTINCT su.user_id) FROM skill_uses su JOIN skills s ON s.id = su.skill_id
     WHERE s.owner_id = ?1 AND s.deleted_at IS NULL AND su.user_id != ?1) AS mcp_users`,
		ctx.user.id,
	);
	return row ?? { installs_of_mine: 0, mcp_users: 0 };
}

const ACCOUNT_STYLES = `
.profile{display:flex;gap:1rem;align-items:flex-start;flex-wrap:wrap}
.avatar{flex:none;width:3rem;height:3rem;border-radius:50%;display:grid;place-items:center;background:var(--accent);color:var(--accent-fg);font-weight:700;font-size:1.1rem;text-transform:uppercase}
.profile .ident{min-width:0;flex:1}
.profile .name{font-size:1.15rem;font-weight:650;margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;word-break:break-word}
.profile .email{color:var(--muted);margin:0;word-break:break-all}
.profile dl{margin-top:.9rem;font-size:.92rem}
.profile dd{word-break:normal;overflow-wrap:anywhere}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:.6rem;margin:1rem 0 0;padding:0;list-style:none}
.stat{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:.7rem .9rem}
.stat-link{display:block;text-decoration:none;color:inherit}
.stat-link:hover{border-color:var(--accent)}
.stat-link:hover .n{color:var(--accent)}
.stat .n{display:block;font-size:1.45rem;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.2}
.stat .l{display:block;color:var(--muted);font-size:.84rem}
.panel-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.25rem 1rem;margin:2.25rem 0 .25rem}
.panel-head h2{margin:0}
.frame{border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--bg);margin-top:.75rem}
.frame iframe{display:block;width:100%;height:560px;border:0;background:transparent}
@media (max-width:40rem){.stats{grid-template-columns:1fr 1fr}.stat .n{font-size:1.25rem}.profile dl{grid-template-columns:1fr;gap:0}.profile dt{margin-top:.45rem;font-size:.82rem}}
`;

function initials(user: User): string {
	const source = user.displayName?.trim() || user.handle;
	const words = source.split(/[\s._-]+/).filter(Boolean);
	return ((words[0]?.[0] ?? "") + (words.length > 1 ? (words[1]?.[0] ?? "") : "")).slice(0, 2) || "?";
}

function fmt(n: number): string {
	return n.toLocaleString("en-US");
}

export function renderAccount(input: { profile: Profile; user: User; reach: Reach; mode: SignInMode; panel: string }): SafeHtml {
	const { profile, user, reach } = input;
	const c = profile.counts;
	const stat = (value: number, label: string, href?: string) =>
		href
			? html`<li><a class="stat stat-link" href="${href}"><span class="n">${fmt(value)}</span><span class="l">${label}</span></a></li>`
			: html`<li class="stat"><span class="n">${fmt(value)}</span><span class="l">${label}</span></li>`;
	return html`<h1>Account</h1>
<section class="card profile" aria-label="Profile">
<div class="avatar" aria-hidden="true">${initials(user)}</div>
<div class="ident">
<p class="name">${profile.display_name ?? `@${profile.handle}`}${profile.is_admin ? html` <span class="badge">Admin</span>` : ""}</p>
<p class="email">${profile.email}</p>
<dl>
<dt>Handle</dt><dd><code>@${profile.handle}</code> <span class="muted">(your skills are <code>@${profile.handle}/…</code>)</span></dd>
<dt>Display name</dt><dd>${profile.display_name ?? html`<span class="muted">Not set</span>`}</dd>
<dt>Signed in with</dt><dd>${SIGN_IN_MODE_LABEL[input.mode]}</dd>
</dl>
</div>
</section>

<ul class="stats" aria-label="Your numbers">
${stat(c.skills_owned, "skills you own", "/skills?scope=mine")}
${stat(c.shared_with_me, "shared with you", "/skills?scope=shared_with_me")}
${stat(c.company_skills, "company skills", "/skills?scope=company")}
${stat(c.installs, "your installs")}
${stat(reach.installs_of_mine, "installs of your skills")}
${stat(reach.mcp_users, "MCP users of your skills")}
</ul>

<div class="panel-head"><h2 id="panel-title">Control panel</h2><a href="/">Connect an agent</a></div>
<p class="muted">Share your skills, choose which skills your agents see over MCP, and answer transfers. Making a skill company-wide, deleting it or transferring it still asks you to confirm on a separate page.</p>
${scriptTag(BRIDGE_SCRIPT)}
<div class="frame"><iframe id="control-panel" title="shareskill control panel" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${input.panel}"></iframe></div>
<noscript><p class="warn">The control panel needs JavaScript. The same controls are available as MCP tools and in the <code>shareskill</code> CLI.</p></noscript>`;
}

account.get("/account", async (c) => {
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	const [profile, reach, csrf, panelHashList] = await Promise.all([
		getProfile(auth.ctx),
		ownerReach(auth.ctx),
		accountCsrfToken(c.env, c.req.raw, auth.user),
		panelScriptHashes(),
	]);
	return shellResponse({
		title: "Account",
		nav: navFor(c.env, auth.user, "account"),
		head: html`<meta name="shareskill-csrf" content="${csrf}">`,
		body: renderAccount({ profile, user: auth.user, reach, mode: signInMode(c.req.raw, c.env), panel: panelHtml }),
		styles: ACCOUNT_STYLES,
		// BRIDGE_SCRIPT sits in the body (before the iframe); PAGE_SCRIPT is appended.
		scripts: [PAGE_SCRIPT],
		extraScriptHashes: [await scriptHash(BRIDGE_SCRIPT), ...panelHashList],
		connectSelf: true,
		wide: true,
	});
});

// ---------------------------------------------------------------------------
// POST /account/tools/call

function jsonError(status: number, code: string, message: string): Response {
	return Response.json(errorBody(code, message), { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

account.post("/account/tools/call", async (c) => {
	const request = c.req.raw;
	const user = await readSessionUser(request, c.env);
	if (!user) return jsonError(401, "unauthorized", "Sign in again: your session has expired.");
	if (!isSameOriginPost(request)) return jsonError(403, "forbidden", "Cross-site request refused.");
	const contentType = request.headers.get("Content-Type") ?? "";
	if (!/^application\/json\s*(;|$)/i.test(contentType)) return jsonError(415, "invalid_request", "Send JSON (Content-Type: application/json).");
	if (!(await verifyCsrf(c.env, request, user, request.headers.get(CSRF_HEADER)))) {
		return jsonError(403, "forbidden", "The page expired or the request did not come from it. Reload the page and try again.");
	}

	if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return jsonError(413, "payload_too_large", "Request too large.");
	const text = await request.text();
	if (text.length > MAX_BODY_BYTES) return jsonError(413, "payload_too_large", "Request too large.");
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return jsonError(400, "invalid_request", "Invalid JSON.");
	}
	const { name, arguments: args } = (body ?? {}) as { name?: unknown; arguments?: unknown };
	if (typeof name !== "string" || !ACCOUNT_TOOLS.has(name)) {
		return jsonError(403, "forbidden", `The tool ${JSON.stringify(String(name))} is not available from the account page.`);
	}
	const tool = tools.find((candidate) => candidate.name === name);
	if (!tool) return jsonError(404, "not_found", `Unknown tool ${name}.`);
	if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
		return jsonError(400, "invalid_request", "arguments must be an object.");
	}

	const app = createAppContext(c.env, user, serviceOrigin(request, c.env));
	const ctx = urlConfirmationToolContext(app, { signal: request.signal, requestId: crypto.randomUUID() });
	const result = await runToolHandler(tool, args ?? {}, ctx);
	return Response.json(result, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
});

// Only POST: anything else on the endpoint is a plain 405.
account.all("/account/tools/call", () => jsonError(405, "invalid_request", "Use POST."));

