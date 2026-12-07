import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchWithEnv } from "./helpers.ts";

const TEAM_DOMAIN = "team.cloudflareaccess.com";
const AUD = "test-edge-app-aud-123";
const JWKS_URL = `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`;

const EDGE_ENV = {
	AUTH_MODE: "access",
	ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
	ACCESS_EDGE_AUD: AUD,
	ADMIN_EMAILS: "admin@example.com",
} as const;

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
	const pair = await generateKeyPair("RS256", { extractable: true });
	privateKey = pair.privateKey;
	publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "edge-key", alg: "RS256", use: "sig" };
});

afterEach(() => {
	vi.restoreAllMocks();
});

function signAccessJwt(
	claims: Record<string, unknown>,
	options: { audience?: string | string[]; issuer?: string; expiresIn?: string } = {},
): Promise<string> {
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256", kid: "edge-key" })
		.setIssuer(options.issuer ?? `https://${TEAM_DOMAIN}`)
		.setAudience(options.audience ?? [AUD])
		.setSubject("edge-subject")
		.setIssuedAt()
		.setExpirationTime(options.expiresIn ?? "5m")
		.sign(privateKey);
}

function stubAccessCerts() {
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url === JWKS_URL) return Response.json({ keys: [publicJwk] });
		return realFetch(input, init);
	});
}

describe("Cloudflare Access edge JWT auth (Managed OAuth)", () => {
	it("rejects missing JWT on /api/v1, /mcp and browser routes", async () => {
		const apiRes = await fetchWithEnv(EDGE_ENV, "/api/v1/me");
		expect(apiRes.status).toBe(401);

		const mcpRes = await fetchWithEnv(EDGE_ENV, "/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(mcpRes.status).toBe(401);

		const pageRes = await fetchWithEnv(EDGE_ENV, "/", { headers: { Accept: "text/html" } });
		expect(pageRes.status).toBe(401);
	});

	it("authenticates /api/v1/me, /mcp and browser pages with a valid Cf-Access-Jwt-Assertion", async () => {
		stubAccessCerts();
		const jwt = await signAccessJwt({ email: "edge-user@example.com", name: "Edge User" });

		const apiRes = await fetchWithEnv(EDGE_ENV, "/api/v1/me", {
			headers: { "Cf-Access-Jwt-Assertion": jwt },
		});
		expect(apiRes.status).toBe(200);
		const me = (await apiRes.json()) as { email: string; handle: string };
		expect(me.email).toBe("edge-user@example.com");
		expect(me.handle).toBe("edge-user");

		const landingRes = await fetchWithEnv(EDGE_ENV, "/", {
			headers: { "Cf-Access-Jwt-Assertion": jwt, Accept: "text/html" },
		});
		expect(landingRes.status).toBe(200);
		expect(await landingRes.text()).toContain("Signed in as edge-user@example.com");

		const mcpInit = await fetchWithEnv(EDGE_ENV, "/mcp", {
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": jwt,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
			}),
		});
		expect(mcpInit.status).toBe(200);
	});

	it("rejects wrong audience and non-company email", async () => {
		stubAccessCerts();
		const wrongAudJwt = await signAccessJwt({ email: "edge-user@example.com" }, { audience: ["other-aud"] });
		const wrongAudRes = await fetchWithEnv(EDGE_ENV, "/api/v1/me", {
			headers: { "Cf-Access-Jwt-Assertion": wrongAudJwt },
		});
		expect(wrongAudRes.status).toBe(401);

		const outsiderJwt = await signAccessJwt({ email: "outsider@other.org" });
		const outsiderRes = await fetchWithEnv(EDGE_ENV, "/api/v1/me", {
			headers: { "Cf-Access-Jwt-Assertion": outsiderJwt },
		});
		expect(outsiderRes.status).toBe(403);
	});

	it("allows admin user to open /admin and redirects /logout to /cdn-cgi/access/logout", async () => {
		stubAccessCerts();
		const adminJwt = await signAccessJwt({ email: "admin@example.com" });

		const adminRes = await fetchWithEnv(EDGE_ENV, "/admin", {
			headers: { "Cf-Access-Jwt-Assertion": adminJwt, Accept: "text/html" },
		});
		expect(adminRes.status).toBe(200);

		const logoutRes = await fetchWithEnv(EDGE_ENV, "/logout", {
			method: "POST",
			headers: { "Cf-Access-Jwt-Assertion": adminJwt },
		});
		expect(logoutRes.status).toBe(302);
		expect(logoutRes.headers.get("Location")).toBe("/cdn-cgi/access/logout");
	});
});
