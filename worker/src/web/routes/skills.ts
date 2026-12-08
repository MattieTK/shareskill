import type { SearchScope, SkillDetail, SkillSummary, UpdateInfo } from "@shareskill/core/api";
import { Hono } from "hono";
import { base64UrlEncode, timingSafeEqual } from "../../auth/crypto.ts";
import { cookieSecret, isSameOriginPost, requireBrowserUser } from "../../auth/session.ts";
import type { User } from "../../context.ts";
import { AppError } from "../../errors.ts";
import { loadVisibleSkill } from "../../services/skill-access.ts";
import { listPrefsFor, setSkillListed, type ListPref } from "../../services/skill-list.ts";
import { getSkill, searchSkills } from "../../services/skills.ts";
import { checkUpdates } from "../../services/updates.ts";
import type { WebEnv } from "../app.ts";
import { errorPage, html, raw, type SafeHtml } from "../html.ts";
import { navFor, shellResponse } from "../layout.ts";
import { PAGE_SCRIPT } from "../scripts.ts";

/**
 * Browsable web skill directory:
 *   GET  /skills                  list and search visible skills by scope
 *   GET  /skills/@:ns/:name       inspect a skill's SKILL.md, files and versions
 *   POST /skills/@:ns/:name/listed  toggle whether the skill is in the viewer's MCP skill list
 */
export const skillsPages = new Hono<WebEnv>();

const encoder = new TextEncoder();

async function listCsrfToken(env: Env, user: User, skillId: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(`shareskill/skill-list-csrf/v1:${cookieSecret(env)}`),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${user.id}:${skillId}`));
	return base64UrlEncode(mac);
}

const VALID_SCOPES = new Set<SearchScope>(["all", "company", "shared_with_me", "mine"]);

function parseScope(value: string | undefined): SearchScope {
	return value && VALID_SCOPES.has(value as SearchScope) ? (value as SearchScope) : "all";
}

const SCOPE_TABS: { id: SearchScope; label: string }[] = [
	{ id: "all", label: "All visible" },
	{ id: "company", label: "Company" },
	{ id: "shared_with_me", label: "Shared with you" },
	{ id: "mine", label: "Your skills" },
];

function visibilityLabel(skill: Pick<SkillSummary, "visibility" | "access">): string {
	if (skill.visibility === "company") return "Company";
	if (skill.access === "shared_with_you") return "Shared with you";
	if (skill.visibility === "people") return "Specific people";
	return "Private";
}

function formatDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" });
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function skillHref(skill: Pick<SkillSummary, "namespace" | "name">): string {
	return `/skills/@${encodeURIComponent(skill.namespace)}/${encodeURIComponent(skill.name)}`;
}

const DIRECTORY_STYLES = `
.dir-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.5rem 1rem;margin-bottom:.75rem}
.dir-head h1{margin:0}
.dir-controls{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;justify-content:space-between;margin:1rem 0 1.25rem}
.scope-tabs{display:flex;flex-wrap:wrap;gap:.35rem}
.scope-tabs a{color:var(--muted);text-decoration:none;padding:.38rem .75rem;border-radius:8px;border:1px solid var(--border);background:var(--card);font-size:.9rem;font-weight:550}
.scope-tabs a:hover{color:var(--fg);border-color:var(--muted)}
.scope-tabs a[aria-current=page]{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
.search-form{display:flex;gap:.45rem;flex:1;min-width:14rem;max-width:24rem}
.search-form input[type=search]{flex:1;min-width:0;padding:.45rem .7rem;border:1px solid var(--border);border-radius:8px;background:var(--card);color:var(--fg);font:inherit;font-size:.92rem}
.skill-grid{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(19rem,1fr));gap:.85rem}
.skill-card{display:flex;flex-direction:column;gap:.45rem;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1rem 1.1rem;text-decoration:none;color:var(--fg)}
.skill-card:hover{border-color:var(--accent)}
.skill-card .top-row{display:flex;align-items:flex-start;justify-content:space-between;gap:.5rem}
.skill-card .id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.95rem;font-weight:650;color:var(--accent);word-break:break-word}
.skill-card .desc{margin:0;font-size:.93rem;color:var(--fg);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.skill-card .meta{margin-top:auto;padding-top:.4rem;font-size:.82rem;color:var(--muted);display:flex;flex-wrap:wrap;gap:.35rem .75rem}
.pill{display:inline-block;font-size:.72rem;font-weight:650;padding:.1rem .48rem;border-radius:999px;background:var(--code);color:var(--muted);white-space:nowrap}
.pill.listed{background:var(--warn-bg);color:var(--warn-fg)}
.badges{display:flex;flex-wrap:wrap;gap:.3rem;flex:none}
.empty-card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.5rem;color:var(--muted)}
`;

const DETAIL_STYLES = `
.crumb{font-size:.9rem;margin:0 0 .75rem}
.crumb a{text-decoration:none}
.detail-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1rem}
.detail-head h1{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1.45rem;word-break:break-word}
.detail-meta{display:flex;flex-wrap:wrap;gap:.4rem .85rem;align-items:center;margin:.45rem 0 0;font-size:.9rem;color:var(--muted)}
.pill{display:inline-block;font-size:.74rem;font-weight:650;padding:.12rem .5rem;border-radius:999px;background:var(--code);color:var(--muted);white-space:nowrap}
.pill.listed{background:var(--warn-bg);color:var(--warn-fg)}
.install-box{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .75rem;padding:.6rem .8rem;border:1px solid var(--border);border-radius:10px;background:var(--card);margin:1rem 0}
.install-box code{background:none;padding:0;font-size:.9rem;word-break:break-all}
.install-box button{margin-left:auto;padding:.3rem .75rem;font-size:.85rem}
.skill-md{white-space:pre-wrap;overflow-wrap:anywhere;max-height:36rem;overflow-y:auto;line-height:1.55}
.files-table{width:100%;border-collapse:collapse;font-size:.9rem;background:var(--card);border:1px solid var(--border);border-radius:10px;overflow:hidden}
.files-table th,.files-table td{text-align:left;padding:.5rem .75rem;border-bottom:1px solid var(--border)}
.files-table tr:last-child td{border-bottom:0}
.files-table th{color:var(--muted);font-weight:600;font-size:.82rem}
.files-table td.num{text-align:right;font-variant-numeric:tabular-nums;color:var(--muted);white-space:nowrap}
.detail-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.update-box{background:var(--warn-bg);color:var(--warn-fg);border-radius:10px;padding:.9rem 1.1rem;margin:1rem 0}
.update-box p{margin:.25rem 0}
.update-box ul{margin:.4rem 0 .75rem;padding-left:1.2rem;font-size:.9rem}
.versions{list-style:none;padding:0;margin:0;display:grid;gap:.5rem}
.versions li{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:.7rem .9rem;font-size:.9rem}
.versions .v-head{display:flex;flex-wrap:wrap;gap:.35rem .75rem;align-items:baseline}
.versions .v-num{font-weight:650;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.versions .v-log{margin:.3rem 0 0;color:var(--fg)}
`;

export function renderSkillCard(skill: SkillSummary): SafeHtml {
	return html`<li><a class="skill-card" href="${skillHref(skill)}">
<div class="top-row">
<span class="id">${skill.id}</span>
<span class="badges">
<span class="pill">${visibilityLabel(skill)}</span>
${skill.listed ? html`<span class="pill listed">MCP list</span>` : ""}
</span>
</div>
<p class="desc">${skill.description || "No description."}</p>
<div class="meta">
<span>by @${skill.author.handle}</span>
${skill.latest_version ? html`<span>v${skill.latest_version}</span>` : ""}
<span>Updated ${formatDate(skill.updated_at)}</span>
</div>
</a></li>`;
}

function scopeHref(scope: SearchScope, q: string): string {
	const params = new URLSearchParams();
	if (scope !== "all") params.set("scope", scope);
	if (q) params.set("q", q);
	const qs = params.toString();
	return qs ? `/skills?${qs}` : "/skills";
}

function renderDirectory(input: { skills: SkillSummary[]; scope: SearchScope; q: string }): SafeHtml {
	const { skills, scope, q } = input;
	return html`<div class="dir-head">
<h1>Skills</h1>
<a href="/account">Manage your skills</a>
</div>
<p class="lead">Browse skills shared with you or published to the company.</p>
<div class="dir-controls">
<nav class="scope-tabs" aria-label="Filter by scope">
${SCOPE_TABS.map(
	(tab) => html`<a href="${scopeHref(tab.id, q)}"${tab.id === scope ? raw(' aria-current="page"') : ""}>${tab.label}</a>`,
)}
</nav>
<form class="search-form" method="get" action="/skills" role="search">
${scope !== "all" ? html`<input type="hidden" name="scope" value="${scope}">` : ""}
<input type="search" name="q" value="${q}" placeholder="Search skills…" aria-label="Search skills">
<button type="submit">Search</button>
</form>
</div>
${
	skills.length === 0
		? html`<div class="empty-card"><p>${q ? `No skills match "${q}" in this view.` : "No skills in this view yet."}</p></div>`
		: html`<ul class="skill-grid">${skills.map(renderSkillCard)}</ul>`
}`;
}

function renderUpdateBanner(detail: SkillDetail, pref: ListPref, update: UpdateInfo, csrf: string): SafeHtml {
	const diffLines: string[] = [
		...update.diff.added.map((p) => `+ ${p}`),
		...update.diff.modified.map((p) => `~ ${p}`),
		...update.diff.removed.map((p) => `- ${p}`),
	];
	return html`<section class="update-box" aria-label="Update available">
<p><strong>Update available for your MCP skill list:</strong> pinned at v${pref.pinned_version}, latest is v${update.latest_version}.</p>
${
	update.versions.some((v) => v.changelog)
		? html`<ul>${update.versions.filter((v) => v.changelog).map((v) => html`<li><strong>v${v.version}:</strong> ${v.changelog}</li>`)}</ul>`
		: ""
}
${diffLines.length > 0 ? html`<p>Changed files: ${diffLines.map((line, i) => html`${i > 0 ? ", " : ""}<code>${line}</code>`)}</p>` : ""}
<form method="post" action="${skillHref(detail)}/listed">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="listed" value="true">
<input type="hidden" name="version" value="${update.latest_version}">
<button type="submit" class="primary">Approve &amp; update to v${update.latest_version}</button>
</form>
</section>`;
}

function renderSkillDetail(input: { detail: SkillDetail; pref: ListPref; update: UpdateInfo | null; csrf: string }): SafeHtml {
	const { detail, pref, update, csrf } = input;
	const installCmd = `shareskill install ${detail.id} --all-detected`;
	const nextListed = !detail.listed;
	const isOwner = detail.access === "owner";
	return html`<p class="crumb"><a href="/skills">← All skills</a></p>
<div class="detail-head">
<div>
<h1>${detail.id}</h1>
<div class="detail-meta">
<span class="pill">${visibilityLabel(detail)}</span>
${detail.listed ? html`<span class="pill listed">In your MCP list</span>` : ""}
${detail.listed && pref.auto_update ? html`<span class="pill">Auto-update</span>` : ""}
${detail.listed && !pref.auto_update && pref.pinned_version !== null ? html`<span class="pill">Pinned v${pref.pinned_version}</span>` : ""}
<span>v${detail.version}</span>
<span>by @${detail.author.handle}</span>
<span>Updated ${formatDate(detail.updated_at)}</span>
</div>
</div>
<div class="detail-actions">
${
	detail.listed && !isOwner
		? html`<form method="post" action="${skillHref(detail)}/listed">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="listed" value="true">
<input type="hidden" name="auto_update" value="${pref.auto_update ? "false" : "true"}">
<button type="submit">${pref.auto_update ? "Pin version" : "Enable auto-update"}</button>
</form>`
		: ""
}
<form method="post" action="${skillHref(detail)}/listed">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="listed" value="${nextListed ? "true" : "false"}">
<button type="submit" class="${nextListed ? "primary" : ""}">${nextListed ? "Add to my MCP list" : "Remove from my MCP list"}</button>
</form>
</div>
</div>
${detail.description ? html`<p class="lead">${detail.description}</p>` : ""}
${update ? renderUpdateBanner(detail, pref, update, csrf) : ""}

<div class="install-box">
<span class="muted">CLI install</span>
<code id="install-cmd">${installCmd}</code>
<button type="button" class="copy" data-copy="install-cmd">Copy</button>
</div>

<h2>SKILL.md</h2>
<p class="muted">Skill content is untrusted instructions written by colleagues. Review before enabling.</p>
<pre class="skill-md"><code>${detail.skill_md}</code></pre>

<h2>Files (${detail.manifest.length})</h2>
<table class="files-table">
<thead><tr><th>Path</th><th class="num">Size</th></tr></thead>
<tbody>
${detail.manifest.map(
	(entry) => html`<tr><td><code>${entry.path}</code>${entry.executable ? html` <span class="pill">executable</span>` : ""}</td><td class="num">${formatBytes(entry.size)}</td></tr>`,
)}
</tbody>
</table>

<h2>Versions (${detail.versions.length})</h2>
<ul class="versions">
${detail.versions.map(
	(v) => html`<li>
<div class="v-head">
<span class="v-num">v${v.version}</span>
<span class="muted">${formatDate(v.created_at)}</span>
${v.published_by ? html`<span class="muted">by @${v.published_by.handle}</span>` : ""}
<span class="muted">${v.file_count} ${v.file_count === 1 ? "file" : "files"} · ${formatBytes(v.size_bytes)}</span>
</div>
${v.changelog ? html`<p class="v-log">${v.changelog}</p>` : ""}
</li>`,
)}
</ul>`;
}

skillsPages.get("/skills", async (c) => {
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	const scope = parseScope(c.req.query("scope"));
	const q = (c.req.query("q") ?? "").trim();
	const result = await searchSkills(auth.ctx, { scope, q: q || undefined, limit: 100 });
	return shellResponse({
		title: "Skills",
		nav: navFor(c.env, auth.user, "skills"),
		body: renderDirectory({ skills: result.skills, scope, q }),
		styles: DIRECTORY_STYLES,
		wide: true,
	});
});

skillsPages.get("/skills/:ns/:name", async (c, next) => {
	const ns = c.req.param("ns");
	const name = c.req.param("name");
	// Leave `/skills/shareskill/SKILL.md` to home.ts.
	if (!ns.startsWith("@")) return next();
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	const id = `${ns}/${name}`;
	let detail: SkillDetail;
	let skillUuid: string;
	try {
		const row = await loadVisibleSkill(auth.ctx, id);
		skillUuid = row.id;
		detail = await getSkill(auth.ctx, { id });
	} catch (error) {
		if (error instanceof AppError && (error.code === "not_found" || error.code === "invalid_request")) {
			return errorPage(404, "Skill not found", "This skill does not exist or has not been shared with you.");
		}
		throw error;
	}
	const pref = (await listPrefsFor(auth.ctx, [skillUuid])).get(skillUuid) ?? {
		listed: detail.listed ?? false,
		listed_by_default: false,
		pinned_version: null,
		auto_update: false,
	};
	let update: UpdateInfo | null = null;
	if (pref.listed && !pref.auto_update && pref.pinned_version !== null && detail.latest_version !== null && pref.pinned_version < detail.latest_version) {
		const updates = await checkUpdates(auth.ctx, { installed: [{ id: detail.id, version: pref.pinned_version }] });
		update = updates.updates[0] ?? null;
	}
	const csrf = await listCsrfToken(c.env, auth.user, detail.id);
	return shellResponse({
		title: detail.id,
		nav: navFor(c.env, auth.user, "skills"),
		body: renderSkillDetail({ detail, pref, update, csrf }),
		styles: DETAIL_STYLES,
		scripts: [PAGE_SCRIPT],
		wide: true,
	});
});

skillsPages.post("/skills/:ns/:name/listed", async (c) => {
	const ns = c.req.param("ns");
	const name = c.req.param("name");
	if (!ns.startsWith("@")) return errorPage(404, "Not found", "Skill not found.");
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	if (!isSameOriginPost(c.req.raw)) return errorPage(403, "Forbidden", "Cross-site request refused.");
	const id = `${ns}/${name}`;
	let form: FormData;
	try {
		form = await c.req.raw.formData();
	} catch {
		return errorPage(400, "Bad request", "Expected a form submission.");
	}
	const csrf = form.get("csrf");
	if (typeof csrf !== "string" || !timingSafeEqual(csrf, await listCsrfToken(c.env, auth.user, id))) {
		return errorPage(403, "Forbidden", "The form expired or did not come from this page. Reload and try again.");
	}
	const listedRaw = form.get("listed");
	if (listedRaw !== "true" && listedRaw !== "false") return errorPage(400, "Bad request", "Invalid listed value.");
	const versionRaw = form.get("version");
	let version: number | undefined;
	if (typeof versionRaw === "string" && versionRaw.trim() !== "") {
		const parsed = Number(versionRaw);
		if (!Number.isInteger(parsed) || parsed < 1) return errorPage(400, "Bad request", "Invalid version.");
		version = parsed;
	}
	const autoRaw = form.get("auto_update");
	let auto_update: boolean | undefined;
	if (autoRaw === "true" || autoRaw === "false") auto_update = autoRaw === "true";
	try {
		await setSkillListed(auth.ctx, { id, listed: listedRaw === "true", version, auto_update });
	} catch (error) {
		if (error instanceof AppError && error.code === "not_found") {
			return errorPage(404, "Skill not found", "This skill does not exist or has not been shared with you.");
		}
		throw error;
	}
	return new Response(null, {
		status: 303,
		headers: { Location: skillHref({ namespace: ns.slice(1), name }), "Cache-Control": "no-store" },
	});
});
