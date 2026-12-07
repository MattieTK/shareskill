/**
 * Minimal server-rendered HTML for browser pages (home, account, consent,
 * login, /admin, /confirm). No external scripts or styles; inline CSS with a
 * dark-mode-aware palette (docs/SPEC.md §9.3). Pages that need JavaScript
 * (src/web/layout.ts) inline it and allow exactly those scripts by hash in
 * the CSP (`CspOptions`); every other page allows no script at all.
 *
 *   return htmlResponse(page("Title", html`<p>Hello ${name}</p>`));
 *
 * Interpolated values are escaped unless they are `SafeHtml` (the result of
 * another `html` template or `raw()`).
 */

export class SafeHtml {
	constructor(readonly value: string) {}
	toString(): string {
		return this.value;
	}
}

export function escapeHtml(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** Marks a string as already-safe HTML. Never pass user input. */
export function raw(value: string): SafeHtml {
	return new SafeHtml(value);
}

type Interpolation = SafeHtml | string | number | boolean | null | undefined | Interpolation[];

function render(value: Interpolation): string {
	if (value === null || value === undefined || value === false) return "";
	if (Array.isArray(value)) return value.map(render).join("");
	if (value instanceof SafeHtml) return value.value;
	return escapeHtml(value);
}

export function html(strings: TemplateStringsArray, ...values: Interpolation[]): SafeHtml {
	let out = strings[0] ?? "";
	values.forEach((value, i) => {
		out += render(value) + (strings[i + 1] ?? "");
	});
	return new SafeHtml(out);
}

export const BASE_STYLES = `
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#57534e;--card:#fff;--border:#e7e5e4;--accent:#c2410c;--accent-fg:#fff;--warn-bg:#fef3c7;--warn-fg:#78350f;--code:#f5f5f4}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--card:#292524;--border:#44403c;--accent:#fb923c;--accent-fg:#1c1917;--warn-bg:#422006;--warn-fg:#fde68a;--code:#0c0a09}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:46rem;margin:0 auto;padding:2.5rem 1rem 4rem}
h1{font-size:1.6rem;margin:0 0 1rem}h2{font-size:1.15rem;margin:2rem 0 .5rem}
p,li{color:var(--fg)}.muted{color:var(--muted)}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem 1.25rem;margin:1rem 0}
.warn{background:var(--warn-bg);color:var(--warn-fg);border-radius:8px;padding:.75rem 1rem;margin:1rem 0}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;background:var(--code);border-radius:6px}
code{padding:.1em .35em}pre{padding:.75rem 1rem;overflow-x:auto;border:1px solid var(--border)}
form{margin:0}label{display:block;font-weight:600;margin:.75rem 0 .35rem}
input[type=email],input[type=text]{width:100%;padding:.6rem .7rem;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
.actions{display:flex;gap:.75rem;margin-top:1.25rem;flex-wrap:wrap}
button{font:inherit;padding:.55rem 1.1rem;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--fg);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg);font-weight:600}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.35rem 1rem;margin:0}dt{color:var(--muted)}dd{margin:0;word-break:break-all}
`;

export function page(title: string, body: SafeHtml): SafeHtml {
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${title === "skillshare" ? title : `${title} · skillshare`}</title>
<style>${raw(BASE_STYLES)}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

/**
 * Per-page CSP additions. By default a page may run no script and make no
 * requests. `scriptHashes` (`'sha256-…'` sources from `scriptHash()`) allows
 * exactly those inline scripts; `connectSelf` allows fetch() to this origin.
 *
 * Note that a `srcdoc` iframe inherits this policy: the account page's
 * embedded control panel runs only because its inline script's hash is listed
 * too, and the panel can't load anything from the network (default-src
 * 'none' also covers frame-src, so it can't navigate itself elsewhere).
 */
export interface CspOptions {
	scriptHashes?: string[];
	connectSelf?: boolean;
}

export function contentSecurityPolicy(options: CspOptions = {}): string {
	const directives = ["default-src 'none'"];
	if (options.scriptHashes?.length) directives.push(`script-src ${options.scriptHashes.join(" ")}`);
	directives.push("style-src 'unsafe-inline'", "img-src 'self' data:");
	if (options.connectSelf) directives.push("connect-src 'self'");
	directives.push("form-action 'self' http: https:", "frame-ancestors 'none'", "base-uri 'none'");
	return directives.join("; ");
}

/** Security headers for every HTML page: no framing, no scripts unless hashed in, no caching. */
export function htmlHeaders(extra?: HeadersInit, csp?: CspOptions): Headers {
	const headers = new Headers(extra);
	headers.set("Content-Type", "text/html; charset=utf-8");
	headers.set("Content-Security-Policy", contentSecurityPolicy(csp));
	headers.set("X-Frame-Options", "DENY");
	headers.set("X-Content-Type-Options", "nosniff");
	// Not "no-referrer": with it, browsers send `Origin: null` on same-origin form
	// posts, which isSameOriginPost() rightly refuses. "same-origin" still never
	// sends a Referer to another site.
	headers.set("Referrer-Policy", "same-origin");
	if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
	return headers;
}

export function htmlResponse(body: SafeHtml, init: { status?: number; headers?: HeadersInit; csp?: CspOptions } = {}): Response {
	return new Response(body.value, { status: init.status ?? 200, headers: htmlHeaders(init.headers, init.csp) });
}

const encoder = new TextEncoder();
const hashCache = new Map<string, Promise<string>>();

/** The CSP source (`'sha256-…'`) that allows an inline `<script>` with exactly this text. Cached per text. */
export function scriptHash(text: string): Promise<string> {
	let hash = hashCache.get(text);
	if (!hash) {
		hash = crypto.subtle.digest("SHA-256", encoder.encode(text)).then((digest) => {
			let binary = "";
			for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
			return `'sha256-${btoa(binary)}'`;
		});
		hashCache.set(text, hash);
	}
	return hash;
}

/** A small error page. */
export function errorPage(status: number, title: string, message: string): Response {
	return htmlResponse(page(title, html`<h1>${title}</h1><p>${message}</p>`), { status });
}
