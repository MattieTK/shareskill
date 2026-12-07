import { Hono } from "hono";
import { readSessionUser } from "../../auth/session.ts";
import type { WebEnv } from "../app.ts";
import { html, htmlResponse, page } from "../html.ts";

export const landing = new Hono<WebEnv>();

landing.get("/", async (c) => {
	const origin = new URL(c.req.url).origin;
	const mcpUrl = `${origin}/mcp`;
	const user = await readSessionUser(c.req.raw, c.env).catch(() => null);
	return htmlResponse(
		page(
			"skillshare",
			html`<h1>skillshare</h1>
<p>Your company's private registry for Agent Skills. Publish a skill folder (<code>SKILL.md</code> plus references and scripts), share it with colleagues or the whole company, and install it into your agents.</p>
${user
	? html`<p class="muted">Signed in as ${user.email} (<code>@${user.handle}</code>).</p><form method="post" action="/logout"><button type="submit">Sign out</button></form>`
	: ""}

<h2>Connect an MCP client</h2>
<p>The MCP endpoint is <code>${mcpUrl}</code> (Streamable HTTP). Clients sign you in with your company account the first time they connect.</p>
<div class="card">
<p><strong>Claude Code</strong></p>
<pre>claude mcp add --transport http skillshare ${mcpUrl}</pre>
<p><strong>Codex, OpenCode and other clients</strong>: add a remote (Streamable HTTP) MCP server with the URL <code>${mcpUrl}</code>.</p>
<p><strong>ChatGPT</strong>: add a custom connector with the URL <code>${mcpUrl}</code>. ChatGPT has no filesystem, so it reads skills inline with the <code>use_skill_in_chat</code> tool.</p>
</div>

<h2>Install the CLI</h2>
<p>The <code>skillshare</code> CLI installs skills into every agent on your machine (Claude Code, Codex, OpenCode, Pi) and keeps them up to date.</p>
<pre>skillshare login --server ${origin}
skillshare search
skillshare install @handle/skill-name --all-detected</pre>`,
		),
	);
});
