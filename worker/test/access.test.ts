import { env } from "cloudflare:workers";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accessConfig, verifyIdToken } from "../src/auth/access.ts";
import { apiFetch, authorizeUrl, CookieJar, consentHandle, exchangeCode, fetchWithEnv, pkcePair, registerClient } from "./helpers.ts";

/**
 * AUTH_MODE=access end to end, with Cloudflare Access simulated by stubbing
 * outbound fetch to its token and JWKS endpoints.
 */

const ACCESS = { AUTH_MODE: "access" } as const;
const config = accessConfig(env);
let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
	const pair = await generateKeyPair("RS256", { extractable: true });
	privateKey = pair.privateKey;
	publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
});

afterEach(() => {
	vi.restoreAllMocks();
});

function signIdToken(claims: Record<string, unknown>, options: { audience?: string; issuer?: string; expiresIn?: string } = {}): Promise<string> {
	return new SignJWT({ email_verified: true, ...claims })
		.setProtectedHeader({ alg: "RS256", kid: "test-key" })
		.setIssuer(options.issuer ?? config.issuer)
		.setAudience(options.audience ?? config.clientId)
		.setSubject("access-subject")
		.setIssuedAt()
		.setExpirationTime(options.expiresIn ?? "5m")
		.sign(privateKey);
}

/** Stubs Access: the token endpoint answers with `idToken(nonce)`, the JWKS endpoint with our key. */
function stubAccess(idToken: (nonce: string) => Promise<string>, nonce: () => string) {
	const realFetch = globalThis.fetch;
	const tokenRequests: URLSearchParams[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url === config.tokenUrl) {
			tokenRequests.push(new URLSearchParams(await request.text()));
			return Response.json({ access_token: "upstream", token_type: "Bearer", id_token: await idToken(nonce()) });
		}
		if (request.url === config.jwksUrl) return Response.json({ keys: [publicJwk] });
		return realFetch(input, init);
	});
	return tokenRequests;
}

function fetchAccess(input: string | URL, init?: RequestInit): Promise<Response> {
	return fetchWithEnv(ACCESS, input, init);
}

/** Consent → Allow; returns the redirect to Access and the browser cookies. */
async function startAuthorization(port: number) {
	const clientId = await registerClient();
	const { verifier, challenge } = await pkcePair();
	const redirectUri = `http://127.0.0.1:${port}/callback`;
	const url = authorizeUrl({ clientId, redirectUri, challenge, state: "client-state" });
	const jar = new CookieJar();
	const page = await fetchAccess(url);
	expect(page.status).toBe(200);
	jar.store(page);
	const allow = await fetchAccess(url, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: "http://localhost" },
		body: new URLSearchParams({ handle: consentHandle(await page.text()), action: "allow" }),
	});
	expect(allow.status).toBe(302);
	jar.store(allow);
	return { clientId, verifier, redirectUri, jar, upstream: new URL(allow.headers.get("Location")!) };
}

describe("Access OIDC upstream", () => {
	it("authorize → Access → callback → code → token → /api/v1/me", async () => {
		const { clientId, verifier, redirectUri, jar, upstream } = await startAuthorization(6100);
		expect(upstream.origin + upstream.pathname).toBe(config.authorizationUrl);
		expect(Object.fromEntries(upstream.searchParams)).toMatchObject({
			response_type: "code",
			client_id: config.clientId,
			redirect_uri: "http://localhost/callback",
			scope: "openid email profile",
			code_challenge_method: "S256",
		});
		const state = upstream.searchParams.get("state")!;
		const nonce = upstream.searchParams.get("nonce")!;
		const tokenRequests = stubAccess((n) => signIdToken({ email: "Access.User@Example.com", name: "Access User", nonce: n }), () => nonce);

		const callback = await fetchAccess(`http://localhost/callback?code=upstream-code&state=${encodeURIComponent(state)}`, { headers: { Cookie: jar.header() } });
		expect(callback.status, await callback.clone().text()).toBe(302);
		expect(tokenRequests[0]?.get("code")).toBe("upstream-code");
		expect(tokenRequests[0]?.get("code_verifier")).toBeTruthy();
		expect(tokenRequests[0]?.get("client_secret")).toBe(config.clientSecret);

		const location = new URL(callback.headers.get("Location")!);
		expect(location.origin).toBe("http://127.0.0.1:6100");
		expect(location.searchParams.get("state")).toBe("client-state");
		const token = await exchangeCode({ clientId, code: location.searchParams.get("code")!, redirectUri, verifier });
		expect(token.status).toBe(200);
		const { access_token } = (await token.json()) as { access_token: string };
		const me = await apiFetch("/api/v1/me", access_token);
		expect(await me.json()).toMatchObject({ email: "access.user@example.com", handle: "access-user", display_name: "Access User" });
	});

	it("rejects a non-company email from Access with access_denied", async () => {
		const { upstream, jar } = await startAuthorization(6101);
		const nonce = upstream.searchParams.get("nonce")!;
		stubAccess((n) => signIdToken({ email: "outsider@other.example", nonce: n }), () => nonce);
		const callback = await fetchAccess(`http://localhost/callback?code=c&state=${encodeURIComponent(upstream.searchParams.get("state")!)}`, { headers: { Cookie: jar.header() } });
		expect(callback.status).toBe(302);
		const location = new URL(callback.headers.get("Location")!);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("code")).toBeNull();
	});

	it("rejects an id_token for another audience", async () => {
		const { upstream, jar } = await startAuthorization(6102);
		const nonce = upstream.searchParams.get("nonce")!;
		stubAccess((n) => signIdToken({ email: "aud@example.com", nonce: n }, { audience: "someone-else" }), () => nonce);
		const callback = await fetchAccess(`http://localhost/callback?code=c&state=${encodeURIComponent(upstream.searchParams.get("state")!)}`, { headers: { Cookie: jar.header() } });
		expect(new URL(callback.headers.get("Location")!).searchParams.get("error")).toBe("server_error");
	});

	it("refuses a callback without the browser's binding cookie", async () => {
		const { upstream } = await startAuthorization(6103);
		const callback = await fetchAccess(`http://localhost/callback?code=c&state=${encodeURIComponent(upstream.searchParams.get("state")!)}`);
		expect(callback.status).toBe(400);
	});

	it("browser /login goes through Access and sets a session", async () => {
		const login = await fetchAccess("http://localhost/login?return_to=/admin");
		expect(login.status).toBe(302);
		const jar = new CookieJar();
		jar.store(login);
		const upstream = new URL(login.headers.get("Location")!);
		const nonce = upstream.searchParams.get("nonce")!;
		stubAccess((n) => signIdToken({ email: "admin@example.com", nonce: n }), () => nonce);
		const callback = await fetchAccess(`http://localhost/callback?code=c&state=${encodeURIComponent(upstream.searchParams.get("state")!)}`, { headers: { Cookie: jar.header() } });
		expect(callback.status).toBe(302);
		expect(callback.headers.get("Location")).toBe("/admin");
		expect(callback.headers.getSetCookie().some((cookie) => cookie.startsWith("__Host-shareskill-session="))).toBe(true);
	});
});

describe("verifyIdToken", () => {
	const keys = () => createLocalJWKSet({ keys: [publicJwk] });

	it("accepts a valid token and normalizes the email", async () => {
		const identity = await verifyIdToken(config, await signIdToken({ email: " Jane@Example.COM ", nonce: "n1" }), { nonce: "n1", keys: keys() });
		expect(identity).toEqual({ email: "jane@example.com", name: null, subject: "access-subject" });
	});

	it.each([
		["wrong issuer", { issuer: "https://evil.example" }, {}],
		["wrong audience", { audience: "other-client" }, {}],
		["expired", { expiresIn: "-5m" }, {}],
		["wrong nonce", {}, { nonce: "other" }],
		["missing email", {}, { email: undefined }],
	])("rejects %s", async (_name, signOptions, claimOverrides) => {
		const token = await signIdToken({ email: "jane@example.com", nonce: "n1", ...claimOverrides }, signOptions);
		await expect(verifyIdToken(config, token, { nonce: "n1", keys: keys() })).rejects.toThrow();
	});
});
