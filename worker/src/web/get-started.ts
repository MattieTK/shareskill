import type { SkillSummary } from "@shareskill/core/api";
import type { User } from "../context.ts";
import { html, raw, type SafeHtml } from "./html.ts";
import { fillPlaceholders, type ClientGuide, type GuideStep } from "./onboarding/clients.ts";
import { renderSkillCard } from "./routes/skills.ts";

/**
 * The home page (docs/SPEC.md §15). Signed out: a short introduction and Sign
 * in. Signed in: "Get started", onboarding tailored to the user's agent: a
 * client picker (one tab per `ClientGuide` from onboarding/clients.ts, choice
 * remembered per browser), the generic "any agent" prompt, the CLI and the
 * shareskill skill download. Every guide string is filled with the real
 * origin and MCP URL (`fillPlaceholders`) and rendered as text, never HTML.
 */

export const CLIENT_STORAGE_KEY = "shareskill.client";

export interface GetStartedInput {
	user: User;
	/** The origin users and clients reach this deployment at (serviceOrigin). */
	origin: string;
	guides: ClientGuide[];
	genericPrompt: string;
	/** Recent visible skills to preview in the main-page directory section. */
	skills?: SkillSummary[];
}

/** Used only while onboarding/clients.ts has no `genericSetupPrompt`. */
const FALLBACK_PROMPT = `Connect to my company's shareskill server, a remote MCP server (Streamable HTTP) at {{MCP_URL}}.
Add it to your MCP configuration under the name "shareskill", then tell me how to sign in (it opens my company sign-in in a browser).
Once connected, call the shareskill tool setup_shareskill and save the skill it returns where it says, so you know how to find and install my colleagues' skills.`;

const STYLES = `
.hero{margin:0 0 1.5rem}
.hero h1{margin-bottom:.35rem}
.server{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .75rem;margin:1rem 0 0;padding:.6rem .75rem;border:1px solid var(--border);border-radius:10px;background:var(--card)}
.server .k{color:var(--muted);font-size:.85rem}
.server code{font-size:.95rem;word-break:break-all;background:none;padding:0}
.server button{margin-left:auto}
.step-h{display:flex;align-items:baseline;gap:.6rem;margin:2.25rem 0 .75rem}
.step-h h2{margin:0}
.num{flex:none;display:inline-grid;place-items:center;width:1.6rem;height:1.6rem;border-radius:50%;background:var(--accent);color:var(--accent-fg);font-weight:700;font-size:.85rem}
.picker{display:grid;grid-template-columns:repeat(auto-fill,minmax(9.25rem,1fr));gap:.5rem;margin:0 0 1rem}
.picker [role=tab]{text-align:left;padding:.6rem .75rem;border-radius:10px;border:1px solid var(--border);background:var(--card);line-height:1.25;min-height:3.25rem}
.picker [role=tab] .n{display:block;font-weight:600}
.picker [role=tab] .t{display:block;color:var(--muted);font-size:.78rem;text-transform:capitalize}
.picker [role=tab][aria-selected=true]{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.guide{overflow-wrap:anywhere;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:1.25rem}
.guide>h3{margin:0;font-size:1.15rem}
.guide .tag{margin:.15rem 0 0;color:var(--muted)}
.gets{list-style:none;padding:0;margin:1rem 0 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:.5rem}
.gets li{border:1px solid var(--border);border-radius:10px;padding:.55rem .7rem;font-size:.9rem;color:var(--muted)}
.gets li strong{display:flex;justify-content:space-between;gap:.5rem;color:var(--fg);font-weight:600}
.gets .st{font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.03em;padding:.05rem .45rem;border-radius:999px;background:var(--code);color:var(--muted);white-space:nowrap;align-self:center}
.gets .on .st{background:var(--accent);color:var(--accent-fg)}
.gets .part .st{background:var(--warn-bg);color:var(--warn-fg)}
ol.steps{list-style:none;counter-reset:s;padding:0;margin:1.25rem 0 0}
ol.steps>li{counter-increment:s;position:relative;padding:0 0 1rem 2.25rem}
ol.steps>li::before{content:counter(s);position:absolute;left:0;top:.05rem;width:1.5rem;height:1.5rem;border-radius:50%;border:1px solid var(--border);display:grid;place-items:center;font-size:.8rem;font-weight:700;color:var(--muted)}
ol.steps h4{margin:0 0 .25rem;font-size:1rem}
.body p{margin:.25rem 0;white-space:pre-line}
.guide p code,.guide li code,.notes code{overflow-wrap:anywhere}
.code{margin:.6rem 0 .25rem;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--code)}
.code-head{display:flex;align-items:center;gap:.5rem;padding:.3rem .35rem .3rem .75rem;border-bottom:1px solid var(--border);font-size:.8rem;color:var(--muted)}
.code-head .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.code pre{margin:0;border:0;border-radius:0}
.code.wrap pre{white-space:pre-wrap;overflow-wrap:anywhere}
.code pre code{padding:0;background:none}
button.copy{margin-left:auto;padding:.2rem .65rem;font-size:.8rem;border-radius:6px}
button.copy.done{border-color:var(--accent);color:var(--accent)}
.try{margin-top:.5rem;padding-top:1rem;border-top:1px dashed var(--border)}
.try h4{margin:0;font-size:1rem}
.notes{margin:1rem 0 0;padding-left:1.1rem;color:var(--muted);font-size:.92rem}
.src{margin:1rem 0 0;font-size:.8rem;color:var(--muted);overflow-wrap:anywhere}
.src a{color:inherit}
.any{border:1px solid var(--accent);border-radius:12px;padding:1.25rem;background:var(--card)}
.any h2{margin:0 0 .35rem}
.any p{margin:.25rem 0}
.empty{color:var(--muted)}
.intro ul{padding-left:1.1rem}
.intro .actions{margin:1.5rem 0 .5rem}
.home-dir{margin:1.75rem 0 2rem}
.home-dir-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.25rem 1rem;margin:0 0 .75rem}
.home-dir-head h2{margin:0}
.skill-grid{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:.75rem}
.skill-card{display:flex;flex-direction:column;gap:.4rem;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:.9rem 1rem;text-decoration:none;color:var(--fg)}
.skill-card:hover{border-color:var(--accent)}
.skill-card .top-row{display:flex;align-items:flex-start;justify-content:space-between;gap:.4rem}
.skill-card .id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9rem;font-weight:650;color:var(--accent);word-break:break-word}
.skill-card .desc{margin:0;font-size:.9rem;color:var(--fg);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.skill-card .meta{margin-top:auto;padding-top:.35rem;font-size:.8rem;color:var(--muted);display:flex;flex-wrap:wrap;gap:.3rem .65rem}
.pill{display:inline-block;font-size:.7rem;font-weight:650;padding:.08rem .42rem;border-radius:999px;background:var(--code);color:var(--muted);white-space:nowrap}
.pill.listed{background:var(--warn-bg);color:var(--warn-fg)}
.badges{display:flex;flex-wrap:wrap;gap:.25rem;flex:none}
@media (max-width:40rem){.guide,.any{padding:1rem}.picker{grid-template-columns:1fr 1fr}ol.steps>li{padding-left:2rem}}
`;

export const GET_STARTED_STYLES = STYLES;

/** Ids for code blocks; unique within one rendered page. */
class Ids {
	private n = 0;
	next(prefix: string): string {
		this.n += 1;
		return `${prefix}-${this.n}`;
	}
}

/** Plain text with `inline code` spans; everything is escaped. */
function richText(text: string): SafeHtml {
	const parts = text.split("`");
	if (parts.length % 2 === 0) return html`${text}`; // unbalanced backticks: plain text
	return html`${parts.map((part, i) => (i % 2 === 1 ? html`<code>${part}</code>` : part))}`;
}

function paragraphs(text: string): SafeHtml {
	return html`${text
		.split(/\n{2,}/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => html`<p>${richText(p)}</p>`)}`;
}

/** A copyable block. `wrap` for prose (prompts); commands and config scroll sideways so they copy exactly as shown. */
export function codeBlock(ids: Ids, code: string, options: { label: string; copyLabel: string; wrap?: boolean }): SafeHtml {
	const id = ids.next("code");
	return html`<div class="code${options.wrap ? " wrap" : ""}">
<div class="code-head"><span class="label">${options.label}</span><button type="button" class="copy" data-copy="${id}" aria-label="${options.copyLabel}">Copy</button></div>
<pre><code id="${id}">${code}</code></pre>
</div>`;
}

const LANG_LABEL: Record<NonNullable<GuideStep["codeLang"]>, string> = { sh: "Terminal", json: "JSON", toml: "TOML", text: "Text" };

function isWebUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === "https:" || protocol === "http:";
	} catch {
		return false;
	}
}

function sourceLabel(value: string): string {
	try {
		const url = new URL(value);
		return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return value;
	}
}

const SKILLS_OVER_MCP: Record<ClientGuide["skillsOverMcp"], { status: string; cls: string }> = {
	yes: { status: "Yes", cls: "on" },
	beta: { status: "Beta", cls: "part" },
	experimental: { status: "Experimental", cls: "part" },
	no: { status: "Not yet", cls: "" },
};

function whatYouGet(guide: ClientGuide): SafeHtml {
	const mcp = SKILLS_OVER_MCP[guide.skillsOverMcp];
	return html`<ul class="gets" aria-label="What you get in ${guide.name}">
<li class="${mcp.cls}"><strong>Skills over MCP <span class="st">${mcp.status}</span></strong>${guide.skillsOverMcp === "no" ? "Use the tools, or install skills with the CLI." : "Skills shared with you show up as native skills."}</li>
<li class="${guide.rendersPanel ? "on" : ""}"><strong>Control panel <span class="st">${guide.rendersPanel ? "Yes" : "No"}</span></strong>${guide.rendersPanel ? "Ask for your shareskill control panel in the chat." : html`Use the one on your <a href="/account">Account</a> page.`}</li>
<li class="${guide.cliInstall ? "on" : ""}"><strong>CLI installs <span class="st">${guide.cliInstall ? "Yes" : "No"}</span></strong>${guide.cliInstall ? html`<code>shareskill install</code> puts skills on disk.` : "No local skills folder."}</li>
</ul>`;
}

function renderGuide(guide: ClientGuide, origin: string, ids: Ids, selected: boolean): SafeHtml {
	const fill = (text: string) => fillPlaceholders(text, origin);
	const steps = guide.steps.map((step) => {
		const label = step.file ? fill(step.file) : LANG_LABEL[step.codeLang ?? "sh"];
		return html`<li>
<h4>${richText(fill(step.title))}</h4>
${step.body ? html`<div class="body">${paragraphs(fill(step.body))}</div>` : ""}
${step.code ? codeBlock(ids, fill(step.code), { label, copyLabel: `Copy: ${fill(step.title)}`, wrap: step.codeLang === "text" }) : ""}
</li>`;
	});
	const sources = guide.sources.filter(isWebUrl);
	return html`<section class="guide" role="tabpanel" id="guide-${guide.id}" aria-labelledby="tab-${guide.id}" tabindex="0"${selected ? "" : raw(" hidden")}>
<h3>${guide.name}</h3>
<p class="tag">${fill(guide.tagline)}</p>
${whatYouGet(guide)}
<ol class="steps">${steps}</ol>
<div class="try">
<h4>Check it works</h4>
<p class="muted">Ask ${guide.name}:</p>
${codeBlock(ids, fill(guide.tryPrompt), { label: "Prompt", copyLabel: `Copy the prompt for ${guide.name}`, wrap: true })}
</div>
${guide.notes?.length ? html`<ul class="notes">${guide.notes.map((note) => html`<li>${richText(fill(note))}</li>`)}</ul>` : ""}
${sources.length
	? html`<p class="src">Steps checked against ${sources.map((src, i) => html`${i > 0 ? ", " : ""}<a href="${src}" rel="noopener noreferrer" target="_blank">${sourceLabel(src)}</a>`)}${guide.verifiedOn ? html` on ${guide.verifiedOn}` : ""}.</p>`
	: ""}
</section>`;
}

function picker(guides: ClientGuide[]): SafeHtml {
	return html`<div class="picker" role="tablist" aria-label="Your agent" data-remember="${CLIENT_STORAGE_KEY}">
${guides.map(
	(guide, i) =>
		html`<button type="button" role="tab" id="tab-${guide.id}" data-value="${guide.id}" aria-controls="guide-${guide.id}" aria-selected="${i === 0 ? "true" : "false"}" tabindex="${i === 0 ? "0" : "-1"}"><span class="n">${guide.name}</span><span class="t">${guide.kind}</span></button>`,
)}
</div>`;
}

export function renderGetStarted(input: GetStartedInput): SafeHtml {
	const { origin, guides } = input;
	const ids = new Ids();
	const mcpUrl = fillPlaceholders("{{MCP_URL}}", origin);
	const prompt = fillPlaceholders(input.genericPrompt.trim() || FALLBACK_PROMPT, origin);
	const firstName = input.user.displayName?.trim().split(/\s+/)[0];
	const urlId = ids.next("mcp-url");

	const skills = input.skills ?? [];
	return html`<div class="hero">
<h1>Get started</h1>
<p class="lead">${firstName ? `Hi ${firstName}. ` : ""}Connect your agent to shareskill once. After that, skills your colleagues share with you are there when you work.</p>
<div class="server"><span class="k">Your MCP server</span><code id="${urlId}">${mcpUrl}</code><button type="button" class="copy" data-copy="${urlId}" aria-label="Copy the MCP server URL">Copy</button></div>
</div>

${
	skills.length > 0
		? html`<section class="home-dir" aria-labelledby="home-skills">
<div class="home-dir-head"><h2 id="home-skills">Skill directory</h2><a href="/skills">Browse all skills</a></div>
<ul class="skill-grid">${skills.map(renderSkillCard)}</ul>
</section>`
		: ""
}

${guides.length
	? html`<div class="step-h"><span class="num" aria-hidden="true">1</span><h2 id="pick">Pick your agent and follow its steps</h2></div>
${picker(guides)}
${guides.map((guide, i) => renderGuide(guide, origin, ids, i === 0))}`
	: ""}

<div class="step-h"><span class="num" aria-hidden="true">${guides.length ? "2" : "1"}</span><h2 id="any">${guides.length ? "Using another agent? Paste one prompt" : "Paste this into your agent"}</h2></div>
<section class="any" aria-labelledby="any">
<p>This works in any agent that can add a remote MCP server. It connects shareskill, asks you to sign in with your company account, and installs the shareskill skill so the agent knows how to use it.</p>
${codeBlock(ids, prompt, { label: "Prompt for any agent", copyLabel: "Copy the setup prompt for any agent", wrap: true })}
</section>

<h2 id="cli">Install the CLI (optional)</h2>
<p>The <code>shareskill</code> command installs skills as folders on disk for Claude Code, Codex, OpenCode and Pi, checks for updates when your agents start, and works offline. It needs Node.js 20.3 or later; ask whoever runs shareskill at your company where to get it (it is the <code>cli/</code> package of the shareskill repository).</p>
${codeBlock(
	ids,
	`shareskill login --server ${origin}
shareskill search
shareskill install @handle/skill-name --all-detected
shareskill hooks install
shareskill install-self-skill`,
	{ label: "Terminal", copyLabel: "Copy the CLI commands" },
)}
<p class="muted">Signs in through your browser, finds skills you can see, installs one into every agent detected on this machine, checks for updates at session start, and teaches your agents to use the CLI.</p>

<h2 id="skill">The shareskill skill</h2>
<p>A short <code>SKILL.md</code> that teaches an agent to use shareskill: find, inspect and install colleagues' skills, and publish or share only when you ask. Clients with skills over MCP already get it from the server; for others, ask the agent to call <code>setup_shareskill</code>, run <code>shareskill install-self-skill</code>, or save it yourself.</p>
<div class="actions"><a class="button" href="/skills/shareskill/SKILL.md" download="SKILL.md">Download SKILL.md</a></div>`;
}

export function renderSignedOut(): SafeHtml {
	return html`<div class="intro">
<h1>Share Agent Skills across your company</h1>
<p class="lead">shareskill is your company's private registry for Agent Skills.</p>
<ul>
<li>Publish a skill folder (<code>SKILL.md</code> plus references and scripts) and share it with colleagues or the whole company.</li>
<li>Use colleagues' skills in Claude Code, Claude, Codex, OpenCode, Pi and ChatGPT, over MCP or installed with the CLI.</li>
<li>Private by default: a skill is visible only to you until you share it, and only people with a company account can sign in.</li>
</ul>
<div class="actions"><a class="button primary" href="/login?return_to=/">Sign in</a></div>
<p class="muted">After signing in you'll see the setup steps for your agent.</p>
</div>`;
}
