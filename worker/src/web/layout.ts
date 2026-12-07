import { accessEdgeConfig, getAccessEdgeUser } from "../auth/access-edge.ts";
import { devAuthState } from "../auth/dev.ts";
import { isAdminEmail } from "../config.ts";
import type { User } from "../context.ts";
import { BASE_STYLES, html, htmlResponse, raw, scriptHash, type SafeHtml } from "./html.ts";

/**
 * The shared shell of the signed-in pages (docs/SPEC.md §15): a header with
 * the product name, the two main screens (Get started `/`, Account
 * `/account`), Admin for ADMIN_EMAILS, who is signed in and Sign out
 * (POST /logout, same-origin). Signed out, the header shows only Sign in.
 *
 *   return shellResponse({ title: "Account", nav: navFor(c.env, user, "account"), body, scripts: [PAGE_SCRIPT] });
 *
 * `scripts` are the inline scripts the body contains (or that are appended,
 * see `appendScripts`); each is allowed by its sha256 hash in the CSP.
 */

export type Screen = "home" | "skills" | "account" | "admin";

export interface Nav {
	user: User;
	isAdmin: boolean;
	active: Screen | null;
}

export type SignInMode = "edge" | "dev" | "access";

export function navFor(env: Env, user: User, active: Screen | null): Nav {
	return { user, isAdmin: isAdminEmail(env, user.email), active };
}

/** How this request is signed in: Access Managed OAuth at the edge, dev sign-in, or Access for SaaS (our session cookie). */
export function signInMode(request: Request, env: Env): SignInMode {
	if (accessEdgeConfig(env) && getAccessEdgeUser(request)) return "edge";
	if (devAuthState(env, request).mode === "dev") return "dev";
	return "access";
}

export const SIGN_IN_MODE_LABEL: Record<SignInMode, string> = {
	edge: "Cloudflare Access (signed in at the edge)",
	dev: "Dev sign-in (AUTH_MODE=dev, local only)",
	access: "Cloudflare Access (company single sign-on)",
};

const SHELL_STYLES = `
a{color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.skip{position:absolute;left:-999px;top:0;background:var(--card);padding:.5rem 1rem;z-index:2}
.skip:focus{left:1rem;top:.5rem}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.top{background:var(--card);border-bottom:1px solid var(--border)}
.top-in{max-width:64rem;margin:0 auto;padding:.55rem 1rem;display:flex;align-items:center;flex-wrap:wrap;gap:.35rem 1.25rem}
.brand{font-weight:700;font-size:1.05rem;letter-spacing:-.01em;color:var(--fg);text-decoration:none;display:inline-flex;align-items:center;gap:.45rem}
.brand svg{color:var(--accent)}
.nav{display:flex;gap:.15rem}
.nav a{color:var(--muted);text-decoration:none;padding:.4rem .7rem;border-radius:8px;font-weight:550;font-size:.95rem}
.nav a:hover{color:var(--fg);background:var(--code)}
.nav a[aria-current=page]{color:var(--fg);background:var(--code);box-shadow:inset 0 -2px 0 var(--accent)}
.who{margin-left:auto;display:flex;align-items:center;gap:.6rem;min-width:0;font-size:.875rem;color:var(--muted)}
.who-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:18rem}
.who button,.who .button{padding:.35rem .8rem;font-size:.875rem}
main{max-width:50rem}
main.wide{max-width:64rem}
.button{display:inline-block;font:inherit;padding:.55rem 1.1rem;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--fg);text-decoration:none;cursor:pointer}
.button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg);font-weight:600}
.button:hover,button:hover{border-color:var(--muted)}
.button.primary:hover,button.primary:hover{filter:brightness(1.05);border-color:var(--accent)}
.lead{font-size:1.075rem;color:var(--muted);margin-top:-.25rem}
.badge{display:inline-block;font-size:.72rem;font-weight:650;letter-spacing:.02em;text-transform:uppercase;padding:.1rem .45rem;border-radius:999px;background:var(--warn-bg);color:var(--warn-fg);vertical-align:middle}
@media (max-width:40rem){
main{padding:1.5rem 1rem 3rem}
.top-in{padding:.5rem 1rem}
.nav{order:3;width:100%;margin:0 -.7rem}
.who-text{max-width:9.5rem}
}
`;

const LOGO = raw(
	`<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="2" y="2" width="7" height="7" rx="2" fill="currentColor"/><rect x="11" y="2" width="7" height="7" rx="2" fill="currentColor" opacity=".55"/><rect x="2" y="11" width="7" height="7" rx="2" fill="currentColor" opacity=".55"/><rect x="11" y="11" width="7" height="7" rx="2" fill="currentColor" opacity=".3"/></svg>`,
);

function navLink(href: string, label: string, screen: Screen, active: Screen | null): SafeHtml {
	return html`<a href="${href}"${active === screen ? raw(' aria-current="page"') : ""}>${label}</a>`;
}

function header(nav: Nav | null): SafeHtml {
	if (!nav) {
		return html`<header class="top"><div class="top-in">
<a class="brand" href="/">${LOGO}shareskill</a>
<div class="who"><a class="button" href="/login?return_to=/">Sign in</a></div>
</div></header>`;
	}
	const name = nav.user.displayName ? `${nav.user.displayName} (${nav.user.email})` : nav.user.email;
	return html`<header class="top"><div class="top-in">
<a class="brand" href="/">${LOGO}shareskill</a>
<nav class="nav" aria-label="Main">
${navLink("/", "Get started", "home", nav.active)}
${navLink("/skills", "Skills", "skills", nav.active)}
${navLink("/account", "Account", "account", nav.active)}
${nav.isAdmin ? navLink("/admin", "Admin", "admin", nav.active) : ""}
</nav>
<div class="who">
<span class="who-text" title="${name}">Signed in as ${nav.user.email}</span>
<form method="post" action="/logout"><button type="submit">Sign out</button></form>
</div>
</div></header>`;
}

export interface ShellOptions {
	title: string;
	nav: Nav | null;
	body: SafeHtml;
	/** Extra CSS for this page. */
	styles?: string;
	/** Every inline script the page runs. Appended to <body> unless `appendScripts` is false (then the body includes them itself via `scriptTag`). */
	scripts?: string[];
	appendScripts?: boolean;
	/** CSP hashes for scripts that aren't the page's own, e.g. the srcdoc control panel's (a srcdoc iframe inherits this page's CSP). */
	extraScriptHashes?: string[];
	/** Extra <head> content, e.g. a <meta> for the CSRF token. */
	head?: SafeHtml;
	wide?: boolean;
	connectSelf?: boolean;
	status?: number;
}

export function scriptTag(text: string): SafeHtml {
	return html`<script>${raw(text)}</script>`;
}

export async function shellResponse(options: ShellOptions): Promise<Response> {
	const scripts = options.scripts ?? [];
	const title = options.title === "shareskill" ? options.title : `${options.title} · shareskill`;
	const document = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
${options.head ?? ""}
<style>${raw(BASE_STYLES)}${raw(SHELL_STYLES)}${raw(options.styles ?? "")}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${header(options.nav)}
<main id="main"${options.wide ? raw(' class="wide"') : ""}>${options.body}</main>
<div id="live" class="sr-only" aria-live="polite"></div>
${options.appendScripts === false ? "" : scripts.map(scriptTag)}
</body>
</html>`;
	return htmlResponse(document, {
		status: options.status ?? 200,
		csp: { scriptHashes: [...(await Promise.all(scripts.map(scriptHash))), ...(options.extraScriptHashes ?? [])], connectSelf: options.connectSelf ?? false },
	});
}
