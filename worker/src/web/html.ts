/**
 * Minimal server-rendered HTML for browser pages (landing, consent, login,
 * and later /admin and /confirm). No external scripts or styles; inline CSS
 * with a dark-mode-aware palette (docs/SPEC.md §9.3).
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

const STYLES = `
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
<style>${raw(STYLES)}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

/** Security headers for every HTML page: no framing, no scripts, no caching. */
export function htmlHeaders(extra?: HeadersInit): Headers {
	const headers = new Headers(extra);
	headers.set("Content-Type", "text/html; charset=utf-8");
	headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self' http: https:; frame-ancestors 'none'; base-uri 'none'");
	headers.set("X-Frame-Options", "DENY");
	headers.set("X-Content-Type-Options", "nosniff");
	// Not "no-referrer": with it, browsers send `Origin: null` on same-origin form
	// posts, which isSameOriginPost() rightly refuses. "same-origin" still never
	// sends a Referer to another site.
	headers.set("Referrer-Policy", "same-origin");
	if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
	return headers;
}

export function htmlResponse(body: SafeHtml, init: { status?: number; headers?: HeadersInit } = {}): Response {
	return new Response(body.value, { status: init.status ?? 200, headers: htmlHeaders(init.headers) });
}

/** A small error page. */
export function errorPage(status: number, title: string, message: string): Response {
	return htmlResponse(page(title, html`<h1>${title}</h1><p>${message}</p>`), { status });
}
