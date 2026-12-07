import { getAccessEdgeUser } from "./access-edge.ts";
import { serviceOrigin } from "./dev.ts";
import { env as workersEnv } from "cloudflare:workers";
import { createAppContext, type AppContext, type User } from "../context.ts";
import { sealJson, unsealJson } from "./crypto.ts";
import { loadUser } from "./users.ts";

/**
 * Browser session for /admin and /confirm/* (docs/SPEC.md §4): an AES-GCM
 * sealed cookie (encrypted and authenticated with a key derived from
 * COOKIE_ENCRYPTION_KEY), HttpOnly, Secure, SameSite=Lax, `__Host-` prefixed.
 * It is set by the same upstream login as the OAuth flow (/login, or as a
 * side effect of authorizing an MCP client or the CLI).
 */

export const SESSION_COOKIE = "__Host-shareskill-session";
export const LOGIN_COOKIE = "__Host-shareskill-login";
const SESSION_PURPOSE = "shareskill/session/v1";
const LOGIN_PURPOSE = "shareskill/login/v1";
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
export const LOGIN_TTL_SECONDS = 10 * 60;

interface SessionPayload {
	uid: string;
	exp: number;
}

/** In-flight browser login (state for the upstream redirect), sealed into LOGIN_COOKIE. */
export interface PendingLogin {
	state: string;
	nonce: string;
	verifier: string;
	returnTo: string;
	exp: number;
}

export function cookieSecret(env: Env): string {
	const secret = env.COOKIE_ENCRYPTION_KEY;
	if (!secret || secret.length < 32) {
		throw new Error("COOKIE_ENCRYPTION_KEY must be set to at least 32 characters (openssl rand -hex 32)");
	}
	return secret;
}

export function readCookie(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index === -1) continue;
		if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
	}
	return null;
}

export function setCookieHeader(name: string, value: string, maxAgeSeconds: number): string {
	return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookieHeader(name: string): string {
	return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** `Set-Cookie` value that starts a browser session for `user`. */
export async function createSessionCookie(env: Env, user: User): Promise<string> {
	const payload: SessionPayload = { uid: user.id, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS };
	return setCookieHeader(SESSION_COOKIE, await sealJson(cookieSecret(env), SESSION_PURPOSE, payload), SESSION_TTL_SECONDS);
}

/** The session's user, or null (no cookie, tampered, expired, or user gone). */
export async function readSessionUser(request: Request, env: Env): Promise<User | null> {
	const edgeUser = getAccessEdgeUser(request);
	if (edgeUser) return edgeUser;
	const value = readCookie(request, SESSION_COOKIE);
	if (!value) return null;
	const payload = await unsealJson<SessionPayload>(cookieSecret(env), SESSION_PURPOSE, value);
	if (!payload || typeof payload.uid !== "string" || payload.exp * 1000 < Date.now()) return null;
	return loadUser(env, payload.uid);
}

export async function createLoginCookie(env: Env, pending: Omit<PendingLogin, "exp">): Promise<string> {
	const payload: PendingLogin = { ...pending, exp: Math.floor(Date.now() / 1000) + LOGIN_TTL_SECONDS };
	return setCookieHeader(LOGIN_COOKIE, await sealJson(cookieSecret(env), LOGIN_PURPOSE, payload), LOGIN_TTL_SECONDS);
}

export async function readLoginCookie(request: Request, env: Env): Promise<PendingLogin | null> {
	const value = readCookie(request, LOGIN_COOKIE);
	if (!value) return null;
	const payload = await unsealJson<PendingLogin>(cookieSecret(env), LOGIN_PURPOSE, value);
	if (!payload || payload.exp * 1000 < Date.now()) return null;
	return payload;
}

/** Only same-site relative paths are allowed as post-login destinations. */
export function safeReturnTo(value: string | null | undefined): string {
	if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/";
	return value;
}

export type BrowserAuth = { ok: true; user: User; ctx: AppContext } | { ok: false; response: Response };

/**
 * Gate for browser pages (/admin, /confirm/*). Returns the signed-in user and
 * an AppContext, or a response to send instead: a redirect to /login that
 * comes back to this URL (GET/HEAD), or 401 for other methods.
 *
 *   const auth = await requireBrowserUser(request);
 *   if (!auth.ok) return auth.response;
 *   auth.user.email; auth.ctx.db;
 */
export async function requireBrowserUser(request: Request, env: Env = workersEnv): Promise<BrowserAuth> {
	const user = await readSessionUser(request, env);
	if (user) return { ok: true, user, ctx: createAppContext(env, user, serviceOrigin(request, env)) };
	if (request.method === "GET" || request.method === "HEAD") {
		const url = new URL(request.url);
		const login = new URL("/login", url.origin);
		login.searchParams.set("return_to", url.pathname + url.search);
		return { ok: false, response: new Response(null, { status: 302, headers: { Location: login.toString(), "Cache-Control": "no-store" } }) };
	}
	return { ok: false, response: new Response("Sign in required", { status: 401, headers: { "Cache-Control": "no-store" } }) };
}

/**
 * CSRF defence for browser POSTs (in addition to SameSite=Lax): the Origin
 * header, when present, must be this Worker's origin; browsers always send it
 * on cross-origin form posts.
 */
export function isSameOriginPost(request: Request): boolean {
	const origin = request.headers.get("Origin");
	if (origin === null) {
		const fetchSite = request.headers.get("Sec-Fetch-Site");
		return fetchSite === null || fetchSite === "same-origin" || fetchSite === "none";
	}
	return origin === new URL(request.url).origin;
}
