import { Hono } from "hono";
import { requireBrowserUser } from "../../auth/session.ts";
import { isAdminEmail } from "../../config.ts";
import type { User } from "../../context.ts";
import { getAdminStats, type AdminStats } from "../../services/admin.ts";
import type { WebEnv } from "../app.ts";
import { errorPage, html, raw, type SafeHtml } from "../html.ts";
import { navFor, shellResponse } from "../layout.ts";

/**
 * /admin: aggregate-only admin panel (docs/SPEC.md §1, §9.3), and the same
 * data as JSON at /admin/stats.json. Gated by the browser session plus
 * ADMIN_EMAILS: not signed in → the normal browser login, signed in but not an
 * admin → 403. All redaction happens in services/admin.ts.
 */
export const admin = new Hono<WebEnv>();

type Gate = { ok: true; user: User; stats: () => Promise<AdminStats> } | { ok: false; response: Response };

async function gate(request: Request, env: Env, json: boolean): Promise<Gate> {
	const auth = await requireBrowserUser(request, env);
	if (!auth.ok) return auth;
	if (!isAdminEmail(env, auth.user.email)) {
		const response = json
			? Response.json({ error: { code: "forbidden", message: "Admins only." } }, { status: 403, headers: { "Cache-Control": "no-store" } })
			: errorPage(403, "Admins only", "This page is only available to the administrators listed in ADMIN_EMAILS.");
		return { ok: false, response };
	}
	return { ok: true, user: auth.user, stats: () => getAdminStats(auth.ctx) };
}

admin.get("/admin", async (c) => {
	const result = await gate(c.req.raw, c.env, false);
	if (!result.ok) return result.response;
	return shellResponse({ title: "Admin", nav: navFor(c.env, result.user, "admin"), body: renderAdmin(await result.stats(), result.user), wide: true });
});

admin.get("/admin/stats.json", async (c) => {
	const result = await gate(c.req.raw, c.env, true);
	if (!result.ok) return result.response;
	return Response.json(await result.stats(), {
		headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
	});
});

// ---------------------------------------------------------------------------
// Rendering

const ADMIN_STYLES = `
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr));gap:.75rem;margin:1rem 0}
.stat{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:.8rem 1rem}
.stat .n{display:block;font-size:1.5rem;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.2}
.stat .l{display:block;color:var(--muted);font-size:.85rem}
.stat .s{display:block;color:var(--muted);font-size:.8rem;margin-top:.25rem}
.table{overflow-x:auto;border:1px solid var(--border);border-radius:12px;background:var(--card);margin:.5rem 0 1rem}
table{border-collapse:collapse;width:100%;font-size:.9rem}
th,td{text-align:left;padding:.5rem .75rem;border-bottom:1px solid var(--border);vertical-align:top}
tr:last-child td{border-bottom:0}
th{color:var(--muted);font-weight:600;font-size:.8rem;white-space:nowrap}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
td.nowrap{white-space:nowrap}
td.wrap{word-break:break-all}
.empty{color:var(--muted);padding:.75rem;margin:0}
@media (max-width:40rem){main{padding:1.5rem .75rem 3rem}th,td{padding:.45rem .5rem}.stat .n{font-size:1.3rem}}
`;

function fmt(n: number): string {
	return n.toLocaleString("en-US");
}

function fmtTime(iso: string): string {
	return iso.replace("T", " ").replace(/\.\d+Z$/, "Z").replace(/Z$/, " UTC");
}

function stat(label: string, value: number, sub?: SafeHtml | string): SafeHtml {
	return html`<div class="stat"><span class="n">${fmt(value)}</span><span class="l">${label}</span>${sub ? html`<span class="s">${sub}</span>` : ""}</div>`;
}

function table(headers: { label: string; num?: boolean }[], rows: SafeHtml[], empty: string): SafeHtml {
	if (rows.length === 0) return html`<div class="table"><p class="empty">${empty}</p></div>`;
	return html`<div class="table"><table><thead><tr>${headers.map((h) => html`<th${h.num ? raw(' class="num"') : ""}>${h.label}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function renderAdmin(stats: AdminStats, user: User): SafeHtml {
	const t = stats.totals;
	const clients = t.installs.by_client.map((row) => `${row.client} ${fmt(row.installs)}`).join(" · ");

	return html`<style>${raw(ADMIN_STYLES)}</style>
<h1>Admin</h1>
<p class="muted">Signed in as ${user.email}. Aggregates as of ${fmtTime(stats.generated_at)}.</p>
<div class="warn" role="note"><strong>Privacy:</strong> this view intentionally hides the names, descriptions and content of private and people-shared skills. Anyone with access to the Cloudflare account can still read the database (D1) and bundles (R2) directly.</div>

<h2>Totals</h2>
<div class="stats">
${stat("users", t.users, `${fmt(t.active_users_30d)} active in 30 days`)}
${stat("live skills", t.skills.total, `${fmt(t.skills.company)} company · ${fmt(t.skills.people)} people · ${fmt(t.skills.private)} private`)}
${stat("versions published", t.versions)}
${stat("share grants", t.grants)}
${stat("installs", t.installs.total, clients || "no installs yet")}
${stat("pending transfers", t.pending_transfers)}
</div>

<h2>Top publishers</h2>
${table(
	[{ label: "Email" }, { label: "Handle" }, { label: "Live skills", num: true }, { label: "Versions", num: true }],
	stats.top_publishers.map(
		(row) => html`<tr><td class="wrap">${row.email}</td><td><code>@${row.handle}</code></td><td class="num">${fmt(row.skills)}</td><td class="num">${fmt(row.versions)}</td></tr>`,
	),
	"No skills published yet.",
)}

<h2>Top installers</h2>
${table(
	[{ label: "Email" }, { label: "Handle" }, { label: "Installs", num: true }, { label: "Skills", num: true }],
	stats.top_installers.map(
		(row) => html`<tr><td class="wrap">${row.email}</td><td><code>@${row.handle}</code></td><td class="num">${fmt(row.installs)}</td><td class="num">${fmt(row.skills)}</td></tr>`,
	),
	"No installs yet.",
)}

<h2>Top company skills</h2>
<p class="muted">Only skills shared with the whole company are listed. Installs are counted per user and client.</p>
${table(
	[{ label: "Skill" }, { label: "Author" }, { label: "Installs", num: true }],
	stats.top_skills.map(
		(row) => html`<tr><td class="wrap"><code>${row.id}</code></td><td class="wrap">${row.owner_email}</td><td class="num">${fmt(row.installs)}</td></tr>`,
	),
	"No installs of company skills yet.",
)}
<p class="muted">${fmt(t.installs.non_company)} installs of non-public skills (private, people-shared or deleted).</p>

<h2>Recent activity</h2>
<p class="muted">Last ${stats.recent_activity.length} audit entries. Non-company skills and other people's emails are redacted; details are never shown.</p>
${table(
	[{ label: "Time (UTC)" }, { label: "Actor" }, { label: "Action" }, { label: "Skill" }, { label: "Target" }],
	stats.recent_activity.map(
		(row) => html`<tr><td class="nowrap">${fmtTime(row.at).replace(" UTC", "")}</td><td class="wrap">${row.actor_email ?? "(system)"}</td><td><code>${row.action}</code></td><td class="wrap">${row.skill ?? ""}</td><td class="wrap">${row.target_email ?? ""}</td></tr>`,
	),
	"No activity yet.",
)}`;
}
