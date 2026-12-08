import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { first, nowIso, run } from "../src/db.ts";
import { publishInline } from "../src/services/publish.ts";
import { renderGetStarted } from "../src/web/get-started.ts";
import { scriptHash } from "../src/web/html.ts";
import type { ClientGuide } from "../src/web/onboarding/clients.ts";
import { ACCOUNT_TOOLS, CSRF_HEADER } from "../src/web/routes/account.ts";
import { BRIDGE_SCRIPT, PAGE_SCRIPT } from "../src/web/scripts.ts";
import { fetchWithEnv, ORIGIN, workerFetch } from "./helpers.ts";
import { confirmInBrowser, createSkill, createUser, ctxFor, sessionCookie, uniqueEmail } from "./helpers-sharing.ts";
import type { User } from "../src/context.ts";

/** docs/SPEC.md §15: Get started (/), Account (/account), POST /account/tools/call, the skill download. */

const FIXTURE_GUIDES: ClientGuide[] = [
	{
		id: "claude-code",
		name: "Claude Code",
		tagline: "Terminal agent at {{HOST}}",
		kind: "terminal",
		skillsOverMcp: "beta",
		rendersPanel: false,
		cliInstall: true,
		steps: [
			{ title: "Add the server", body: "Run this in `a terminal`.", code: "claude mcp add --transport http shareskill {{MCP_URL}}", codeLang: "sh" },
			{ title: "Sign in", body: "Type /mcp and pick shareskill." },
		],
		tryPrompt: "List my shareskill skills from {{ORIGIN}}",
		notes: ["Skills appear as /shareskill:<name>"],
		sources: ["https://docs.example.com/claude-code/mcp", "javascript:alert(1)"],
		verifiedOn: "2026-12-07",
	},
	{
		id: "codex",
		name: "Codex <img src=x onerror=alert(1)>",
		tagline: "OpenAI's coding agent",
		kind: "terminal",
		skillsOverMcp: "no",
		rendersPanel: false,
		cliInstall: true,
		steps: [{ title: "Edit the config", code: '[mcp_servers.shareskill]\nurl = "{{MCP_URL}}"', codeLang: "toml", file: "~/.codex/config.toml" }],
		tryPrompt: "Search shareskill",
		sources: [],
		verifiedOn: "2026-12-07",
	},
];

function html(response: Response): Promise<string> {
	return response.text();
}

/** One browser session per user for the whole file (each sessionCookie() call seals a new cookie). */
const sessions = new Map<string, string>();
async function cookieFor(user: User): Promise<string> {
	let cookie = sessions.get(user.id);
	if (!cookie) {
		cookie = await sessionCookie(user);
		sessions.set(user.id, cookie);
	}
	return cookie;
}

async function page(path: string, user?: User): Promise<Response> {
	const headers: Record<string, string> = { Accept: "text/html" };
	if (user) headers.Cookie = await cookieFor(user);
	return workerFetch(path, { headers });
}

function csrfOf(body: string): string {
	const match = /<meta name="shareskill-csrf" content="([^"]+)">/.exec(body);
	expect(match, "csrf meta").toBeTruthy();
	return match![1]!;
}

async function csrfFor(user: User): Promise<string> {
	const response = await page("/account", user);
	expect(response.status).toBe(200);
	return csrfOf(await response.text());
}

async function callTool(
	user: User | null,
	name: string,
	args: Record<string, unknown> = {},
	options: { csrf?: string | null; origin?: string | null; contentType?: string; cookie?: string } = {},
): Promise<Response> {
	const headers: Record<string, string> = { "Content-Type": options.contentType ?? "application/json" };
	if (options.origin !== null) headers.Origin = options.origin ?? ORIGIN;
	const cookie = options.cookie ?? (user ? await cookieFor(user) : undefined);
	if (cookie) headers.Cookie = cookie;
	const csrf = options.csrf === undefined ? (user ? await csrfFor(user) : undefined) : options.csrf;
	if (csrf) headers[CSRF_HEADER] = csrf;
	return workerFetch("/account/tools/call", { method: "POST", headers, body: JSON.stringify({ name, arguments: args }) });
}

describe("GET / (home)", () => {
	it("signed out: a short intro, a Sign in button to /login?return_to=/ and no script", async () => {
		const response = await page("/");
		expect(response.status).toBe(200);
		const body = await html(response);
		expect(body).toContain('href="/login?return_to=/"');
		expect(body).toContain("Sign in");
		expect(body).not.toContain('href="/account"');
		expect(body).not.toContain("<script");
		const csp = response.headers.get("Content-Security-Policy")!;
		expect(csp).toContain("default-src 'none'");
		expect(csp).not.toContain("script-src");
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	});

	it("signed in: Get started with the real MCP URL, navigation, sign out, and only the page script allowed", async () => {
		const user = await createUser(uniqueEmail("home"));
		const response = await page("/", user);
		expect(response.status).toBe(200);
		const body = await html(response);
		expect(body).toContain("<h1>Get started</h1>");
		expect(body).toContain(`${ORIGIN}/mcp`);
		expect(body).toContain(`Signed in as ${user.email}`);
		expect(body).toContain('<a href="/" aria-current="page">Get started</a>');
		expect(body).toContain('<a href="/account">Account</a>');
		expect(body).not.toContain('href="/admin"');
		expect(body).toMatch(/<form method="post" action="\/logout"><button type="submit">Sign out<\/button><\/form>/);
		expect(body).toContain('href="/skills/shareskill/SKILL.md"');
		expect(body).toContain(`shareskill login --server ${ORIGIN}`);
		expect(body).not.toContain("{{");
		const csp = response.headers.get("Content-Security-Policy")!;
		expect(csp).toContain(`script-src ${await scriptHash(PAGE_SCRIPT)};`);
		expect(csp).not.toContain("unsafe-inline' 'sha");
		expect(csp).not.toContain("connect-src");
		expect(csp).toContain("frame-ancestors 'none'");
	});

	it("shows the Admin link to admins only", async () => {
		const admin = await createUser("admin@example.com");
		const body = await html(await page("/", admin));
		expect(body).toContain('<a href="/admin">Admin</a>');
		const adminPage = await html(await page("/admin", admin));
		expect(adminPage).toContain('<a href="/admin" aria-current="page">Admin</a>');
	});

	it("renders every guide with placeholders filled, tabs wired for keyboard use, and untrusted text escaped", () => {
		const user = { id: "u1", email: "eve@example.com", handle: "eve", displayName: "<script>alert(1)</script> Eve" };
		const out = renderGetStarted({
			user,
			origin: "https://skills.acme.test",
			guides: FIXTURE_GUIDES,
			genericPrompt: "Connect to {{MCP_URL}} on {{HOST}} then call setup_shareskill. <b>bold</b>",
		}).value;

		expect(out).not.toContain("{{");
		expect(out).toContain("claude mcp add --transport http shareskill https://skills.acme.test/mcp");
		expect(out).toContain("Terminal agent at skills.acme.test");
		expect(out).toContain("List my shareskill skills from https://skills.acme.test");
		expect(out).toContain('url = &quot;https://skills.acme.test/mcp&quot;');
		expect(out).toContain("~/.codex/config.toml");
		expect(out).toContain("Connect to https://skills.acme.test/mcp on skills.acme.test then call setup_shareskill. &lt;b&gt;bold&lt;/b&gt;");
		expect(out).toContain("<code>a terminal</code>");

		// Untrusted strings are text, never markup.
		expect(out).not.toContain("<img src=x");
		expect(out).toContain("Codex &lt;img src=x onerror=alert(1)&gt;");
		expect(out).not.toContain("<script>alert(1)");
		expect(out).toContain("Skills appear as /shareskill:&lt;name&gt;");
		// Only http(s) sources become links.
		expect(out).toContain('href="https://docs.example.com/claude-code/mcp"');
		expect(out).not.toContain("javascript:");

		// Tabs: one tablist remembered per browser, first selected, others hidden.
		expect(out).toContain('role="tablist" aria-label="Your agent" data-remember="shareskill.client"');
		expect(out).toMatch(/role="tab" id="tab-claude-code" data-value="claude-code" aria-controls="guide-claude-code" aria-selected="true" tabindex="0"/);
		expect(out).toMatch(/role="tab" id="tab-codex" data-value="codex" aria-controls="guide-codex" aria-selected="false" tabindex="-1"/);
		expect(out).toMatch(/role="tabpanel" id="guide-claude-code" aria-labelledby="tab-claude-code" tabindex="0">/);
		expect(out).toMatch(/role="tabpanel" id="guide-codex" aria-labelledby="tab-codex" tabindex="0" hidden>/);
		// What you get, per client.
		expect(out).toContain("Skills over MCP <span class=\"st\">Beta</span>");
		expect(out).toContain("Skills over MCP <span class=\"st\">Not yet</span>");
		// Every code block has a copy button pointing at it.
		const copyTargets = [...out.matchAll(/data-copy="([^"]+)"/g)].map((m) => m[1]!);
		expect(copyTargets.length).toBeGreaterThanOrEqual(6);
		for (const id of copyTargets) expect(out).toContain(`id="${id}"`);
	});

	it("without any guides still offers the generic prompt", () => {
		const out = renderGetStarted({
			user: { id: "u", email: "a@example.com", handle: "a", displayName: null },
			origin: "https://s.example.com",
			guides: [],
			genericPrompt: "",
		}).value;
		expect(out).not.toContain('role="tablist"');
		expect(out).toContain("https://s.example.com/mcp");
		expect(out).toContain("setup_shareskill");
	});
});

describe("GET /skills/shareskill/SKILL.md", () => {
	it("requires a session", async () => {
		const response = await workerFetch("/skills/shareskill/SKILL.md");
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe(`${ORIGIN}/login?return_to=%2Fskills%2Fshareskill%2FSKILL.md`);
	});

	it("downloads the filled skill as markdown", async () => {
		const user = await createUser(uniqueEmail("skill-dl"));
		const response = await workerFetch("/skills/shareskill/SKILL.md", { headers: { Cookie: await cookieFor(user) } });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
		expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="SKILL.md"');
		const text = await response.text();
		expect(text).toMatch(/^---\n[\s\S]*name: shareskill/);
		expect(text).not.toContain("{{ORIGIN}}");
		expect(text).not.toContain("{{MCP_URL}}");
	});
});

describe("GET /account", () => {
	it("redirects to sign-in without a session", async () => {
		const response = await page("/account");
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe(`${ORIGIN}/login?return_to=%2Faccount`);
	});

	it("shows the profile, counts and the sandboxed control panel", async () => {
		const user = await createUser(uniqueEmail("acct"), 'Ada "<b>" Lovelace');
		const other = await createUser(uniqueEmail("acct-other"));
		const mine = await createSkill(user, "my-skill");
		await createSkill(user, "my-other-skill");
		await createSkill(other, "company-wide", { visibility: "company" });
		await run(env.DB, "INSERT INTO installs (user_id, skill_id, version, client, installed_at, last_seen_at) VALUES (?, ?, 1, 'codex', ?, ?)", other.id, mine.uuid, nowIso(), nowIso());

		const response = await page("/account", user);
		expect(response.status).toBe(200);
		const body = await response.text();
		expect(body).toContain("<h1>Account</h1>");
		expect(body).toContain(user.email);
		expect(body).toContain(`<code>@${user.handle}</code>`);
		expect(body).toContain("Ada &quot;&lt;b&gt;&quot; Lovelace");
		expect(body).not.toContain('"<b>"');
		expect(body).toContain("Dev sign-in");
		expect(body).toMatch(/<span class="n">2<\/span><span class="l">skills you own<\/span>/);
		expect(body).toMatch(/<span class="n">\d+<\/span><span class="l">company skills<\/span>/);
		expect(body).toMatch(/<span class="n">1<\/span><span class="l">installs of your skills<\/span>/);
		expect(body).toMatch(/<span class="n">0<\/span><span class="l">MCP users of your skills<\/span>/);
		expect(body).toContain('<a href="/account" aria-current="page">Account</a>');

		// The panel: sandboxed srcdoc iframe without allow-same-origin, bridge before it.
		const iframe = /<iframe id="control-panel"[^>]*>/.exec(body)?.[0] ?? "";
		expect(iframe).toContain('sandbox="allow-scripts"');
		expect(iframe).not.toContain("allow-same-origin");
		expect(iframe).toContain('srcdoc="&lt;!doctype html&gt;');
		expect(body.indexOf(BRIDGE_SCRIPT)).toBeGreaterThan(0);
		expect(body.indexOf(BRIDGE_SCRIPT)).toBeLessThan(body.indexOf('<iframe id="control-panel"'));

		const csp = response.headers.get("Content-Security-Policy")!;
		expect(csp).toContain(await scriptHash(PAGE_SCRIPT));
		expect(csp).toContain(await scriptHash(BRIDGE_SCRIPT));
		expect(csp.match(/'sha256-/g)!.length).toBeGreaterThanOrEqual(3); // + the panel's inline script
		expect(csp).toContain("connect-src 'self'");
		expect(csp).not.toContain("unsafe-eval");
		expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
		expect(csrfOf(body)).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
	});
});

describe("POST /account/tools/call", () => {
	it("runs panel_snapshot for the signed-in user", async () => {
		const user = await createUser(uniqueEmail("tools"));
		await createSkill(user, "snap");
		const response = await callTool(user, "panel_snapshot");
		expect(response.status).toBe(200);
		const result = (await response.json()) as { isError?: boolean; structuredContent: { me: { email: string }; my_skills: { id: string }[] } };
		expect(result.isError).toBeFalsy();
		expect(result.structuredContent.me.email).toBe(user.email);
		expect(result.structuredContent.my_skills.map((s) => s.id)).toEqual([`@${user.handle}/snap`]);
	});

	it("rejects a request without a session", async () => {
		const response = await callTool(null, "panel_snapshot", {}, { csrf: "1.abc" });
		expect(response.status).toBe(401);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
	});

	it("rejects cross-site requests", async () => {
		const user = await createUser(uniqueEmail("xsite"));
		const csrf = await csrfFor(user);
		expect((await callTool(user, "panel_snapshot", {}, { csrf, origin: "https://evil.example" })).status).toBe(403);
		expect((await callTool(user, "panel_snapshot", {}, { csrf, origin: "null" })).status).toBe(403);
	});

	it("rejects a missing, wrong, expired or someone else's CSRF token", async () => {
		const user = await createUser(uniqueEmail("csrf"));
		const other = await createUser(uniqueEmail("csrf-other"));
		const good = await csrfFor(user);
		expect((await callTool(user, "panel_snapshot", {}, { csrf: null })).status).toBe(403);
		expect((await callTool(user, "panel_snapshot", {}, { csrf: good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA") })).status).toBe(403);
		expect((await callTool(user, "panel_snapshot", {}, { csrf: `1.${good.split(".")[1]}` })).status).toBe(403);
		expect((await callTool(user, "panel_snapshot", {}, { csrf: await csrfFor(other) })).status).toBe(403);
		expect((await callTool(user, "panel_snapshot", {}, { csrf: good })).status).toBe(200);
	});

	it("binds the CSRF token to the session cookie", async () => {
		const user = await createUser(uniqueEmail("csrf-session"));
		const csrf = await csrfFor(user); // made with one session cookie…
		const newSession = await sessionCookie(user); // …a later sign-in gets a different one
		expect((await callTool(user, "panel_snapshot", {}, { csrf, cookie: newSession })).status).toBe(403);
	});

	it("requires a JSON body", async () => {
		const user = await createUser(uniqueEmail("ctype"));
		const response = await callTool(user, "panel_snapshot", {}, { contentType: "text/plain" });
		expect(response.status).toBe(415);
	});

	it("only allows the control panel's tools", async () => {
		const user = await createUser(uniqueEmail("allow"));
		const csrf = await csrfFor(user);
		for (const name of ["publish_skill", "finalize_upload", "install_skill", "get_skill", "use_skill_in_chat", "whoami", "open_control_panel", "nope"]) {
			const response = await callTool(user, name, {}, { csrf });
			expect(response.status, name).toBe(403);
		}
		expect([...ACCOUNT_TOOLS].sort()).toEqual(
			["delete_skill", "list_transfers", "panel_snapshot", "respond_to_transfer", "set_skill_listed", "share_skill", "transfer_skill", "unshare_skill"].sort(),
		);
	});

	it("validates arguments like the MCP server", async () => {
		const user = await createUser(uniqueEmail("args"));
		const response = await callTool(user, "set_skill_listed", { id: "@x/y", listed: "yes" });
		expect(response.status).toBe(200);
		const result = (await response.json()) as { isError?: boolean; content: { text: string }[] };
		expect(result.isError).toBe(true);
		expect(JSON.parse(result.content[0]!.text).error.code).toBe("invalid_request");
	});

	it("never skips a confirmation: company share returns confirmation_required, and only the confirm page lets it happen", async () => {
		const user = await createUser(uniqueEmail("confirm"));
		const skill = await createSkill(user, "to-company");
		const csrf = await csrfFor(user);

		const first1 = await callTool(user, "share_skill", { id: skill.id, visibility: "company" }, { csrf });
		expect(first1.status).toBe(200);
		const pending = (await first1.json()) as { structuredContent: { confirmation_required: { confirmation_id: string; url: string } } };
		const { confirmation_id, url } = pending.structuredContent.confirmation_required;
		expect(url).toMatch(new RegExp(`^${ORIGIN}/confirm/[A-Za-z0-9_-]{43}$`));
		expect((await first<{ visibility: string }>(env.DB, "SELECT visibility FROM skills WHERE id = ?", skill.uuid))!.visibility).toBe("private");

		// Re-calling with the id before confirming does not apply it.
		const early = (await (await callTool(user, "share_skill", { id: skill.id, visibility: "company", confirmation_id }, { csrf })).json()) as { isError?: boolean };
		expect(early.isError).toBe(true);
		expect((await first<{ visibility: string }>(env.DB, "SELECT visibility FROM skills WHERE id = ?", skill.uuid))!.visibility).toBe("private");

		expect((await confirmInBrowser(url, user)).status).toBe(200);
		const done = (await (await callTool(user, "share_skill", { id: skill.id, visibility: "company", confirmation_id }, { csrf })).json()) as { isError?: boolean };
		expect(done.isError).toBeFalsy();
		expect((await first<{ visibility: string }>(env.DB, "SELECT visibility FROM skills WHERE id = ?", skill.uuid))!.visibility).toBe("company");
	});

	it("delete also needs a confirmation", async () => {
		const user = await createUser(uniqueEmail("del"));
		const skill = await createSkill(user, "doomed");
		const result = (await (await callTool(user, "delete_skill", { id: skill.id })).json()) as { structuredContent: { confirmation_required?: { url: string } } };
		expect(result.structuredContent.confirmation_required?.url).toContain("/confirm/");
		expect((await first<{ deleted_at: string | null }>(env.DB, "SELECT deleted_at FROM skills WHERE id = ?", skill.uuid))!.deleted_at).toBeNull();
	});

	it("accepts only POST", async () => {
		const response = await workerFetch("/account/tools/call");
		expect(response.status).toBe(405);
	});
});

describe("Access edge sign-in (Managed OAuth)", () => {
	const TEAM_DOMAIN = "team.cloudflareaccess.com";
	const AUD = "web-pages-edge-aud";
	const EDGE_ENV = { AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_EDGE_AUD: AUD } as const;

	afterEach(() => vi.restoreAllMocks());

	async function edgeJwt(email: string): Promise<string> {
		const pair = await generateKeyPair("RS256", { extractable: true });
		const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "k", alg: "RS256", use: "sig" };
		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			if (request.url === `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
			return realFetch(input, init);
		});
		return new SignJWT({ email })
			.setProtectedHeader({ alg: "RS256", kid: "k" })
			.setIssuer(`https://${TEAM_DOMAIN}`)
			.setAudience([AUD])
			.setSubject("s")
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(pair.privateKey);
	}

	it("serves Get started and Account, and the tools endpoint, from the edge identity", async () => {
		const email = uniqueEmail("edge");
		const jwt = await edgeJwt(email);
		const home = await fetchWithEnv(EDGE_ENV, "/", { headers: { "Cf-Access-Jwt-Assertion": jwt, Accept: "text/html" } });
		expect(await home.text()).toContain(`Signed in as ${email}`);

		const accountPage = await fetchWithEnv(EDGE_ENV, "/account", { headers: { "Cf-Access-Jwt-Assertion": jwt, Accept: "text/html" } });
		expect(accountPage.status).toBe(200);
		const body = await accountPage.text();
		expect(body).toContain("Cloudflare Access (signed in at the edge)");
		const csrf = csrfOf(body);

		const call = (token: string | null) =>
			fetchWithEnv(EDGE_ENV, "/account/tools/call", {
				method: "POST",
				headers: { "Cf-Access-Jwt-Assertion": jwt, "Content-Type": "application/json", Origin: ORIGIN, ...(token ? { [CSRF_HEADER]: token } : {}) },
				body: JSON.stringify({ name: "panel_snapshot", arguments: {} }),
			});
		expect((await call(csrf)).status).toBe(200);
		expect((await call(null)).status).toBe(403);
	});
});

describe("GET /skills and /skills/@ns/name (directory)", () => {
	it("lists visible skills, filters by scope, links from Account, and shows detail + MCP list toggle", async () => {
		const author = await createUser(uniqueEmail("dir-author"));
		const viewer = await createUser(uniqueEmail("dir-viewer"));

		const published = await publishInline(ctxFor(author), {
			files: [
				{
					path: "SKILL.md",
					content: "---\nname: docs-helper\ndescription: Helps migrate docs <script>alert(1)</script>\n---\n# Docs Helper\nRun checks before opening a PR.\n",
				},
				{ path: "references/checklist.md", content: "- run tests\n" },
			],
		});
		expect("skill" in published).toBe(true);
		const skillId = "skill" in published ? published.skill.id : "";
		await run(env.DB, "UPDATE skills SET visibility = 'company' WHERE namespace_handle = ? AND name = ?", author.handle, "docs-helper");

		// Private skill owned by author must not appear to viewer.
		const secret = await createSkill(author, "private-only");

		// Signed-out request redirects to login.
		const anon = await workerFetch("/skills");
		expect(anon.status).toBe(302);
		expect(anon.headers.get("Location")).toContain("/login?return_to=%2Fskills");

		// Home page previews visible skills.
		const homeBody = await html(await page("/", viewer));
		expect(homeBody).toContain("Skill directory");
		expect(homeBody).toContain(skillId);
		expect(homeBody).not.toContain(secret.id);

		// Account page links stat cards to filtered directory and uses a 3-column grid.
		const accountBody = await html(await page("/account", viewer));
		expect(accountBody).toContain('href="/skills?scope=company"');
		expect(accountBody).toContain('href="/skills?scope=shared_with_me"');
		expect(accountBody).toContain('href="/skills?scope=mine"');
		expect(accountBody).toContain("grid-template-columns:repeat(3,1fr)");

		// Directory lists company skill, escapes untrusted description, and hides private skills.
		const dirBody = await html(await page("/skills?scope=company", viewer));
		expect(dirBody).toContain("<h1>Skills</h1>");
		expect(dirBody).toContain(skillId);
		expect(dirBody).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(dirBody).not.toContain("<script>alert(1)</script>");
		expect(dirBody).not.toContain(secret.id);

		// Detail page shows SKILL.md, files, and allows toggling MCP list with CSRF.
		const detailPath = `/skills/@${author.handle}/docs-helper`;
		const detailRes = await page(detailPath, viewer);
		expect(detailRes.status).toBe(200);
		const detailBody = await html(detailRes);
		expect(detailBody).toContain(`<h1>${skillId}</h1>`);
		expect(detailBody).toContain("Run checks before opening a PR.");
		expect(detailBody).toContain("references/checklist.md");
		expect(detailBody).toContain("Add to my MCP list");

		const csrfMatch = /<input type="hidden" name="csrf" value="([^"]+)">/.exec(detailBody);
		expect(csrfMatch).toBeTruthy();
		const toggleRes = await workerFetch(`${detailPath}/listed`, {
			method: "POST",
			headers: { Cookie: await cookieFor(viewer), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ csrf: csrfMatch![1]!, listed: "true" }),
		});
		expect(toggleRes.status).toBe(303);
		expect(toggleRes.headers.get("Location")).toBe(detailPath);

		const afterToggle = await html(await page(detailPath, viewer));
		expect(afterToggle).toContain("In your MCP list");
		expect(afterToggle).toContain("Pinned v1");
		expect(afterToggle).toContain("Remove from my MCP list");

		// Publish v2; viewer sees an Update available banner with changelog + file diff and can approve it.
		await publishInline(ctxFor(author), {
			changelog: "Add second checklist item",
			files: [
				{
					path: "SKILL.md",
					content: "---\nname: docs-helper\ndescription: Helps migrate docs <script>alert(1)</script>\n---\n# Docs Helper\nRun checks before opening a PR.\n",
				},
				{ path: "references/checklist.md", content: "- run tests\n- check links\n" },
			],
		});
		const withUpdate = await html(await page(detailPath, viewer));
		expect(withUpdate).toContain("Update available for your MCP skill list");
		expect(withUpdate).toContain("Add second checklist item");
		expect(withUpdate).toContain("~ references/checklist.md");
		expect(withUpdate).toContain("Approve &amp; update to v2");

		const approveRes = await workerFetch(`${detailPath}/listed`, {
			method: "POST",
			headers: { Cookie: await cookieFor(viewer), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ csrf: csrfMatch![1]!, listed: "true", version: "2" }),
		});
		expect(approveRes.status).toBe(303);
		const afterApprove = await html(await page(detailPath, viewer));
		expect(afterApprove).toContain("Pinned v2");
		expect(afterApprove).not.toContain("Update available for your MCP skill list");

		// Private skill returns 404 to another user.
		const hidden = await page(`/skills/@${author.handle}/private-only`, viewer);
		expect(hidden.status).toBe(404);
	});
});
