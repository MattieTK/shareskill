import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { devAuthState, isDevHost } from "../src/auth/dev.ts";
import { requireBrowserUser } from "../src/auth/session.ts";
import { first } from "../src/db.ts";
import { authorizeUrl, CookieJar, devAuthorize, fetchWithEnv as fetchWith, pkcePair, registerClient, workerFetch } from "./helpers.ts";

async function authorizeParams(origin = "http://localhost") {
	const clientId = await registerClient();
	const { challenge } = await pkcePair();
	return authorizeUrl({ clientId, redirectUri: "http://127.0.0.1:5000/callback", challenge, origin });
}

describe("dev auth safety rails", () => {
	it("refuses a non-local host", async () => {
		const url = await authorizeParams("https://shareskill.example.com");
		const response = await fetchWith({}, url);
		expect(response.status).toBe(403);
		expect(await response.text()).toContain("Dev sign-in only runs on localhost");

		const login = await fetchWith({}, "https://shareskill.example.com/login");
		expect(login.status).toBe(403);
	});

	it("allows localhost, 127.0.0.1 and *.ts.net hosts", () => {
		for (const host of ["localhost", "127.0.0.1", "[::1]", "devbox.tail1234.ts.net"]) expect(isDevHost(host)).toBe(true);
		for (const host of ["shareskill.example.com", "ts.net.example.com", "localhost.example.com"]) expect(isDevHost(host)).toBe(false);
	});

	it("refuses without DEV_AUTH_ACK", async () => {
		const response = await fetchWith({ DEV_AUTH_ACK: undefined }, await authorizeParams());
		expect(response.status).toBe(403);
		expect(await response.text()).toContain("DEV_AUTH_ACK");
	});

	it("refuses when PUBLIC_URL is not local", () => {
		const state = devAuthState({ ...env, PUBLIC_URL: "https://shareskill.example.com" } as Env, new Request("http://localhost/authorize"));
		expect(state).toMatchObject({ mode: "dev", allowed: false });
	});

	it("refuses emails outside COMPANY_DOMAINS and creates no user or code", async () => {
		const clientId = await registerClient();
		const { challenge } = await pkcePair();
		const response = await devAuthorize("eve@evil.example", { clientId, redirectUri: "http://127.0.0.1:5001/callback", challenge });
		expect(response.status).toBe(403);
		expect(response.headers.get("Location")).toBeNull();
		expect(await response.text()).toContain("not in one of the company");
		expect(await first(env.DB, "SELECT id FROM users WHERE email = ?", "eve@evil.example")).toBeNull();
	});

	it("does not accept a subdomain of a company domain", async () => {
		const clientId = await registerClient();
		const { challenge } = await pkcePair();
		const response = await devAuthorize("x@sub.example.com", { clientId, redirectUri: "http://127.0.0.1:5002/callback", challenge });
		expect(response.status).toBe(403);
	});

	it("is never active with AUTH_MODE=access", async () => {
		const page = await fetchWith({ AUTH_MODE: "access" }, await authorizeParams());
		expect(page.status).toBe(200);
		expect(await page.text()).not.toContain('name="email"');
	});
});

describe("browser session", () => {
	it("dev /login sets a session that requireBrowserUser accepts", async () => {
		const jar = new CookieJar();
		const form = await workerFetch("/login?return_to=/admin");
		expect(form.status).toBe(200);
		const response = await workerFetch("/login", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://localhost" },
			body: new URLSearchParams({ email: "Browser.User@Example.com", return_to: "/admin" }),
		});
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/admin");
		jar.store(response);
		const setCookie = response.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-shareskill-session="))!;
		expect(setCookie).toMatch(/HttpOnly/);
		expect(setCookie).toMatch(/Secure/);
		expect(setCookie).toMatch(/SameSite=Lax/);

		const auth = await requireBrowserUser(new Request("http://localhost/admin", { headers: { Cookie: jar.header() } }), env);
		expect(auth.ok && auth.user.email).toBe("browser.user@example.com");

		const landing = await workerFetch("/", { headers: { Cookie: jar.header() } });
		expect(await landing.text()).toContain("Signed in as browser.user@example.com");
	});

	it("requireBrowserUser redirects to /login without a session, and rejects tampered cookies", async () => {
		const auth = await requireBrowserUser(new Request("http://localhost/confirm/abc?x=1"), env);
		expect(auth.ok).toBe(false);
		if (auth.ok) return;
		expect(auth.response.status).toBe(302);
		expect(auth.response.headers.get("Location")).toBe("http://localhost/login?return_to=%2Fconfirm%2Fabc%3Fx%3D1");

		const tampered = await requireBrowserUser(new Request("http://localhost/admin", { headers: { Cookie: "__Host-shareskill-session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } }), env);
		expect(tampered.ok).toBe(false);

		const post = await requireBrowserUser(new Request("http://localhost/confirm/abc", { method: "POST" }), env);
		expect(!post.ok && post.response.status).toBe(401);
	});

	it("only redirects to same-site paths after login", async () => {
		const response = await workerFetch("/login", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://localhost" },
			body: new URLSearchParams({ email: "redirect@example.com", return_to: "//evil.example/x" }),
		});
		expect(response.headers.get("Location")).toBe("/");
	});
});

describe("links follow the origin the client uses (dev auth)", () => {
	// PUBLIC_URL is http://localhost in tests; this client talks to another local origin,
	// as with Vite on another port or `tailscale serve`.
	const OTHER = "http://127.0.0.1:8799";

	async function tokenAt(origin: string, email: string): Promise<string> {
		const clientId = await registerClient();
		const { verifier, challenge } = await pkcePair();
		const redirectUri = "http://127.0.0.1:43123/callback";
		const response = await devAuthorize(email, { clientId, redirectUri, challenge, origin });
		expect(response.status, await response.clone().text()).toBe(302);
		const code = new URL(response.headers.get("Location")!).searchParams.get("code")!;
		const token = await workerFetch(`${origin}/oauth/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier }),
		});
		expect(token.status, await token.clone().text()).toBe(200);
		return ((await token.json()) as { access_token: string }).access_token;
	}

	it("REST upload/download URLs and confirmation URLs use the request origin, not PUBLIC_URL", async () => {
		const token = await tokenAt(OTHER, "origin-rest@example.com");
		const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
		const created = await workerFetch(`${OTHER}/api/v1/uploads`, { method: "POST", headers: auth, body: "{}" });
		expect(created.status).toBe(201);
		const { url } = (await created.json()) as { url: string };
		expect(url.startsWith(`${OTHER}/b/ul/`), url).toBe(true);

		const { publishInline } = await import("../src/services/publish.ts");
		const { createAppContext, userFromRow } = await import("../src/context.ts");
		const row = await first<import("../src/db.ts").UserRow>(env.DB, "SELECT * FROM users WHERE email = ?", "origin-rest@example.com");
		await publishInline(createAppContext(env, userFromRow(row!)), {
			files: [{ path: "SKILL.md", content: "---\nname: origin-skill\ndescription: Checks which origin links use.\n---\n\nBody.\n" }],
		});
		const download = await workerFetch(`${OTHER}/api/v1/skills/origin-rest/origin-skill/download`, { method: "POST", headers: auth, body: "{}" });
		expect(((await download.json()) as { url: string }).url.startsWith(`${OTHER}/b/dl/`)).toBe(true);
		const gate = await workerFetch(`${OTHER}/api/v1/skills/origin-rest/origin-skill`, { method: "DELETE", headers: auth });
		expect(gate.status).toBe(202);
		const { confirmation_required } = (await gate.json()) as { confirmation_required: { url: string } };
		expect(confirmation_required.url.startsWith(`${OTHER}/confirm/`), confirmation_required.url).toBe(true);
	});

	it("MCP sessions use the origin the token was issued at", async () => {
		const { McpTestSession } = await import("./helpers.ts");
		const token = await tokenAt(OTHER, "origin-mcp@example.com");
		const session = await McpTestSession.connect(token, {}, OTHER);
		const result = (await session.callTool("publish_skill", { begin_upload: true })).result as { structuredContent: { url: string } };
		expect(result.structuredContent.url.startsWith(`${OTHER}/b/ul/`), result.structuredContent.url).toBe(true);
	});
});
