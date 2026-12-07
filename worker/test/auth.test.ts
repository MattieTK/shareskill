import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { providerOptions } from "../src/auth/provider.ts";
import { handleBaseFromEmail, pickHandle } from "../src/auth/users.ts";
import { all } from "../src/db.ts";
import {
	apiFetch,
	CLI_REDIRECT_URI,
	McpTestSession,
	devAuthorize,
	exchangeCode,
	ORIGIN,
	pkcePair,
	registerClient,
	signIn,
	workerFetch,
	type TokenResponse,
} from "./helpers.ts";

describe("OAuth: dev login → code + PKCE → token → /api/v1/me", () => {
	it("round-trips a CLI-style public client on a loopback port", async () => {
		const { accessToken, refreshToken } = await signIn("jane.doe@example.com");
		expect(refreshToken).toBeTruthy();

		const response = await apiFetch("/api/v1/me", accessToken);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			email: "jane.doe@example.com",
			handle: "jane-doe",
			display_name: null,
			is_admin: false,
			counts: { skills_owned: 0, shared_with_me: 0, company_skills: 0, installs: 0 },
		});
	});

	it("stores {userId, email, handle, origin} as the grant props", async () => {
		const { accessToken } = await signIn("props@example.com");
		const summary = await getOAuthApi(providerOptions(ORIGIN), env).unwrapToken(accessToken);
		const [user] = await all<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = ?", "props@example.com");
		expect(summary?.grant.props).toEqual({ userId: user!.id, email: "props@example.com", handle: "props", origin: ORIGIN });
	});

	it("accepts any loopback port for a client registered with a portless loopback URI", async () => {
		const clientId = await registerClient([CLI_REDIRECT_URI]);
		for (const port of [8123, 54321]) {
			const { verifier, challenge } = await pkcePair();
			const redirectUri = `http://127.0.0.1:${port}/callback`;
			const response = await devAuthorize("ports@example.com", { clientId, redirectUri, challenge, state: `s${port}` });
			expect(response.status).toBe(302);
			const location = new URL(response.headers.get("Location")!);
			expect(location.origin).toBe(`http://127.0.0.1:${port}`);
			expect(location.pathname).toBe("/callback");
			expect(location.searchParams.get("state")).toBe(`s${port}`);
			const token = await exchangeCode({ clientId, code: location.searchParams.get("code")!, redirectUri, verifier });
			expect(token.status).toBe(200);
		}
	});

	it("rejects a redirect URI that was not registered (different path or host)", async () => {
		const clientId = await registerClient([CLI_REDIRECT_URI]);
		const { challenge } = await pkcePair();
		for (const redirectUri of ["http://127.0.0.1:8123/other", "http://evil.example/callback"]) {
			const url = new URL("/authorize", ORIGIN);
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: clientId,
				redirect_uri: redirectUri,
				code_challenge: challenge,
				code_challenge_method: "S256",
			}).toString();
			const response = await workerFetch(url);
			expect(response.status).toBe(400);
			expect(response.headers.get("Location")).toBeNull();
		}
	});

	it("refuses the token exchange with a wrong PKCE verifier", async () => {
		const clientId = await registerClient();
		const { challenge } = await pkcePair();
		const redirectUri = "http://127.0.0.1:9000/callback";
		const response = await devAuthorize("pkce@example.com", { clientId, redirectUri, challenge });
		const code = new URL(response.headers.get("Location")!).searchParams.get("code")!;
		const token = await exchangeCode({ clientId, code, redirectUri, verifier: "not-the-verifier-not-the-verifier-0123456789" });
		expect(token.status).toBe(400);
	});

	it("issues working refresh tokens", async () => {
		const { refreshToken, clientId } = await signIn("refresh@example.com");
		const response = await workerFetch("/oauth/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken!, client_id: clientId }),
		});
		expect(response.status).toBe(200);
		const tokens = (await response.json()) as TokenResponse;
		expect((await apiFetch("/api/v1/me", tokens.access_token)).status).toBe(200);
		// Rotation (the CLI stores the new refresh token): a new one is issued, and it works.
		expect(tokens.refresh_token).toBeTruthy();
		expect(tokens.refresh_token).not.toBe(refreshToken);
		const again = await workerFetch("/oauth/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: clientId }),
		});
		expect(again.status).toBe(200);
	});

	it("a CLI-style token (no resource parameter) works on both /api/v1 and /mcp", async () => {
		const { accessToken } = await signIn("audience@example.com");
		expect((await apiFetch("/api/v1/me", accessToken)).status).toBe(200);
		const mcp = await McpTestSession.connect(accessToken);
		const result = (await mcp.callTool("whoami")).result as { structuredContent?: { email?: string } };
		expect(result.structuredContent?.email).toBe("audience@example.com");
	});

	it("sets a browser session cookie as part of the OAuth sign-in", async () => {
		const clientId = await registerClient();
		const { challenge } = await pkcePair();
		const response = await devAuthorize("browser@example.com", { clientId, redirectUri: "http://127.0.0.1:7000/callback", challenge });
		expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith("__Host-skillshare-session="))).toBe(true);
	});

	it("lets the user deny consent", async () => {
		const clientId = await registerClient();
		const { challenge } = await pkcePair();
		const url = new URL("/authorize", ORIGIN);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: "http://127.0.0.1:7001/callback",
			code_challenge: challenge,
			code_challenge_method: "S256",
			state: "deny-state",
		}).toString();
		const page = await workerFetch(url);
		const cookies = page.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
		const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;
		const response = await workerFetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookies, Origin: ORIGIN },
			body: new URLSearchParams({ handle, action: "deny" }),
		});
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location")!);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("state")).toBe("deny-state");
	});

	it("rejects consent form posts from another origin", async () => {
		const response = await workerFetch("/authorize", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" },
			body: new URLSearchParams({ handle: "x", action: "allow", email: "jane@example.com" }),
		});
		expect(response.status).toBe(403);
	});
});

describe("unauthenticated requests", () => {
	it("are rejected on /api/v1 with a bearer challenge", async () => {
		const response = await apiFetch("/api/v1/me");
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer /);
	});

	it("are rejected on /api/v1 with a bogus token", async () => {
		const response = await apiFetch("/api/v1/me", "not-a-real-token");
		expect(response.status).toBe(401);
	});

	it("are rejected on /mcp and point at the protected resource metadata", async () => {
		const response = await workerFetch("/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		});
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
	});

	it("unknown /api/v1 routes return the spec error format", async () => {
		const { accessToken } = await signIn("notfound@example.com");
		const response = await apiFetch("/api/v1/nope", accessToken);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: { code: "not_found", message: "No route for GET /api/v1/nope" } });
	});
});

describe("discovery metadata", () => {
	it("advertises DCR, PKCE S256 and the token endpoint", async () => {
		const response = await workerFetch("/.well-known/oauth-authorization-server");
		expect(response.status).toBe(200);
		const metadata = (await response.json()) as Record<string, unknown>;
		expect(metadata).toMatchObject({
			issuer: ORIGIN,
			authorization_endpoint: `${ORIGIN}/authorize`,
			token_endpoint: `${ORIGIN}/oauth/token`,
			registration_endpoint: `${ORIGIN}/oauth/register`,
			code_challenge_methods_supported: ["S256"],
		});
	});

	it("publishes one protected resource covering /mcp and /api/v1", async () => {
		const response = await workerFetch("/.well-known/oauth-protected-resource");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ resource: ORIGIN, authorization_servers: [ORIGIN] });
	});
});

describe("handles", () => {
	it("derive from the email local part", () => {
		expect(handleBaseFromEmail("Jane.Doe@Example.com")).toBe("jane-doe");
		expect(handleBaseFromEmail("o'neil+tag@example.com")).toBe("o-neil-tag");
		expect(handleBaseFromEmail("@example.com")).toBe("user");
	});

	it("get a numeric suffix on collision", () => {
		expect(pickHandle("jane", [])).toBe("jane");
		expect(pickHandle("jane", ["jane"])).toBe("jane-2");
		expect(pickHandle("jane", ["jane", "jane-2", "jane-doe"])).toBe("jane-3");
	});

	it("are allocated once and never change", async () => {
		const first = await signIn("sam_lee@example.com");
		const second = await signIn("sam.lee@example.org");
		const again = await signIn("sam_lee@example.com");
		const handles = await Promise.all(
			[first, second, again].map(async ({ accessToken }) => ((await (await apiFetch("/api/v1/me", accessToken)).json()) as { handle: string }).handle),
		);
		expect(handles).toEqual(["sam-lee", "sam-lee-2", "sam-lee"]);
		const audit = await all<{ action: string }>(env.DB, "SELECT action FROM audit_log a JOIN users u ON u.id = a.actor_id WHERE u.email = ? ORDER BY at", "sam_lee@example.com");
		expect(audit.map((row) => row.action)).toEqual(["user.created", "user.login"]);
	});
});
