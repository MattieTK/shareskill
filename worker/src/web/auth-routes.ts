import {
	AuthorizationError,
	CimdFetchError,
	authorizationErrorRedirect,
	type AuthRequest,
	type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { Hono, type Context } from "hono";
import { accessEdgeConfig } from "../auth/access-edge.ts";
import { accessConfig, buildAuthorizeUrl, exchangeCode, upstreamRedirectUri, UpstreamAuthError, verifyIdToken } from "../auth/access.ts";
import { createPkcePair, randomToken, timingSafeEqual } from "../auth/crypto.ts";
import { devAuthState, serviceOrigin } from "../auth/dev.ts";
import {
	clearCookieHeader,
	createLoginCookie,
	createSessionCookie,
	isSameOriginPost,
	LOGIN_COOKIE,
	readLoginCookie,
	readSessionUser,
	safeReturnTo,
	SESSION_COOKIE,
} from "../auth/session.ts";
import { propsForUser, upsertUserOnLogin } from "../auth/users.ts";
import { companyDomains } from "../config.ts";
import type { User } from "../context.ts";
import { AppError } from "../errors.ts";
import { errorPage, html, htmlResponse, page, type SafeHtml } from "./html.ts";
import type { WebEnv } from "./app.ts";

/**
 * Sign-in routes, shared by the OAuth flow (MCP clients, CLI) and browser
 * sessions (/admin, /confirm):
 *
 *   GET  /authorize   parse the OAuth request, show the consent page (plus the
 *                     email field in dev mode)
 *   POST /authorize   Allow: dev mode completes here; Access mode redirects
 *                     to Access. Deny: error redirect back to the client.
 *   GET  /callback    the one redirect URL registered in the Access app; ends
 *                     either an OAuth authorization or a browser login
 *   GET  /login       browser login (?return_to=/admin)
 *   POST /login       dev-mode browser login form
 *   POST /logout      clears the browser session
 *
 * Consent is required before the upstream redirect because clients register
 * themselves (DCR/CIMD) and could otherwise ride an existing Access session
 * (MCP "confused deputy"). The provider's consent/upstream helpers bind each
 * step to the browser with `__Host-` cookies and make it single-use.
 */

interface UpstreamData {
	verifier: string;
	nonce: string;
}

type WebContext = Context<WebEnv>;

export const authRoutes = new Hono<WebEnv>();

function redirect(location: string, headers: Headers = new Headers()): Response {
	headers.set("Location", location);
	headers.set("Cache-Control", "no-store");
	return new Response(null, { status: 302, headers });
}

function devRefusal(c: WebContext): Response | null {
	const dev = devAuthState(c.env, c.req.raw);
	if (dev.mode === "dev" && !dev.allowed) return errorPage(403, "Dev sign-in refused", dev.reason);
	return null;
}

function isDevMode(c: WebContext): boolean {
	return devAuthState(c.env, c.req.raw).mode === "dev";
}

function domainsHint(env: Env): string {
	return companyDomains(env).map((domain) => `@${domain}`).join(", ") || "(COMPANY_DOMAINS is empty)";
}

function oauthErrorPage(error: unknown): Response {
	if (error instanceof AuthorizationError) {
		if (error.redirectTo) return redirect(error.redirectTo);
		return errorPage(400, "Invalid sign-in request", error.description);
	}
	if (error instanceof CimdFetchError) {
		return errorPage(400, "Unknown client", "The client's metadata document could not be loaded.");
	}
	throw error;
}

/** Signs the user in and finishes the OAuth authorization: grant props, session cookie, redirect to client. */
async function completeOAuth(c: WebContext, request: AuthRequest, user: User, headers: Headers, via: "access" | "dev"): Promise<Response> {
	const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
		request,
		userId: user.id,
		metadata: { via },
		scope: request.scope,
		props: propsForUser(user, serviceOrigin(c.req.raw, c.env)),
	});
	headers.append("Set-Cookie", await createSessionCookie(c.env, user));
	return redirect(redirectTo, headers);
}

// ---------------------------------------------------------------------------
// Consent page

function consentPage(
	c: WebContext,
	consent: ConsentDescription,
	handle: string,
	options: { dev: boolean },
): SafeHtml {
	const clientLabel = consent.clientDomain ? html`<strong>${consent.clientName}</strong> (${consent.clientDomain})` : html`<strong>${consent.clientName}</strong>`;
	return page(
		"Connect a client",
		html`<h1>Connect ${clientLabel} to skillshare?</h1>
<div class="card">
<p>This client will be able to act as you on skillshare: search, install, publish and share skills.</p>
<dl>
<dt>Client</dt><dd>${consent.clientName}${consent.clientDomain ? "" : html` <span class="muted">(name not verified)</span>`}</dd>
<dt>Sends you back to</dt><dd><code>${consent.redirectHost}</code></dd>
</dl>
${consent.redirectIsLoopback ? html`<div class="warn">This client runs on your own machine (it redirects to <code>${consent.redirectHost}</code>). Only continue if you just started a sign-in from a CLI or agent you trust.</div>` : ""}
</div>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${handle}">
${options.dev
	? html`<div class="warn"><strong>Dev sign-in.</strong> AUTH_MODE=dev: no password, just type an email in ${domainsHint(c.env)}.</div>
<label for="email">Email</label>
<input id="email" type="email" name="email" required autocomplete="email">`
	: html`<p class="muted">You will sign in with your company account.</p>`}
<div class="actions">
<button class="primary" type="submit" name="action" value="allow">Allow</button>
<button type="submit" name="action" value="deny" formnovalidate>Deny</button>
</div>
</form>`,
	);
}

authRoutes.get("/authorize", async (c) => {
	const refused = devRefusal(c);
	if (refused) return refused;
	const oauth = c.env.OAUTH_PROVIDER;
	let authRequest: AuthRequest;
	let consent: ConsentDescription;
	try {
		authRequest = await oauth.parseAuthRequest(c.req.raw);
		consent = await oauth.describeConsent(authRequest);
	} catch (error) {
		return oauthErrorPage(error);
	}
	const transaction = await oauth.beginConsent(authRequest);
	return htmlResponse(consentPage(c, consent, transaction.handle, { dev: isDevMode(c) }), { headers: transaction.headers });
});

authRoutes.post("/authorize", async (c) => {
	if (!isSameOriginPost(c.req.raw)) return errorPage(403, "Forbidden", "Cross-site form submission refused.");
	const refused = devRefusal(c);
	if (refused) return refused;
	const oauth = c.env.OAUTH_PROVIDER;
	const form = await c.req.formData();
	const handle = String(form.get("handle") ?? "");

	try {
		if (form.get("action") !== "allow") {
			const denied = await oauth.denyConsent(c.req.raw, handle);
			return new Response(null, { status: 302, headers: denied.headers });
		}

		if (isDevMode(c)) {
			// Validate before approveConsent() consumes the single-use handle, so a
			// typo can be corrected on the same page.
			const email = String(form.get("email") ?? "");
			let user: User;
			try {
				({ user } = await upsertUserOnLogin(c.env, { email }));
			} catch (error) {
				if (!(error instanceof AppError)) throw error;
				return emailRefused(email, error.message);
			}
			const approved = await oauth.approveConsent(c.req.raw, handle);
			return completeOAuth(c, approved.request, user, approved.headers, "dev");
		}

		const approved = await oauth.approveConsent(c.req.raw, handle);
		const config = accessConfig(c.env);
		const pkce = await createPkcePair();
		const nonce = randomToken(16);
		const upstream = await oauth.beginUpstream(approved.request, {
			data: { verifier: pkce.verifier, nonce } satisfies UpstreamData,
			headers: approved.headers,
		});
		const origin = new URL(c.req.url).origin;
		return redirect(
			buildAuthorizeUrl(config, { redirectUri: upstreamRedirectUri(origin), state: upstream.state, nonce, codeChallenge: pkce.challenge }),
			upstream.headers,
		);
	} catch (error) {
		return oauthErrorPage(error);
	}
});

/**
 * Dev-mode email refused (e.g. outside COMPANY_DOMAINS). The consent handle
 * is still unused, so going Back reloads the (uncached) consent page with a
 * fresh handle and the user can try another address.
 */
function emailRefused(email: string, message: string): Response {
	return htmlResponse(
		page(
			"Sign-in refused",
			html`<h1>Sign-in refused</h1><p>${message}</p><p class="muted">${email}</p><p>Go back and use an address in one of the company's domains.</p>`,
		),
		{ status: 403 },
	);
}

// ---------------------------------------------------------------------------
// Upstream callback (Access)

authRoutes.get("/callback", async (c) => {
	const url = new URL(c.req.url);
	const state = url.searchParams.get("state");
	if (isDevMode(c)) return errorPage(400, "Not used in dev mode", "AUTH_MODE=dev signs in without Access.");

	const pending = await readLoginCookie(c.req.raw, c.env);
	if (pending && state && timingSafeEqual(pending.state, state)) {
		return finishBrowserLogin(c, pending);
	}

	const oauth = c.env.OAUTH_PROVIDER;
	let resumed;
	try {
		resumed = await oauth.finishUpstream<UpstreamData>(c.req.raw);
	} catch (error) {
		if (error instanceof AuthorizationError) {
			return errorPage(400, "Sign-in expired", "This sign-in link has expired or was already used. Start again from your client.");
		}
		throw error;
	}
	const { request: authRequest, data, headers } = resumed;
	const code = url.searchParams.get("code");
	if (url.searchParams.get("error") || !code) {
		return redirect(authorizationErrorRedirect(authRequest, "access_denied", "Sign-in was cancelled or failed at the identity provider."), headers);
	}

	try {
		const config = accessConfig(c.env);
		const idToken = await exchangeCode(config, { code, redirectUri: upstreamRedirectUri(url.origin), codeVerifier: data.verifier });
		const identity = await verifyIdToken(config, idToken, { nonce: data.nonce });
		const { user } = await upsertUserOnLogin(c.env, { email: identity.email, displayName: identity.name });
		return completeOAuth(c, authRequest, user, headers, "access");
	} catch (error) {
		if (error instanceof AppError && error.code === "forbidden") {
			return redirect(authorizationErrorRedirect(authRequest, "access_denied", error.message), headers);
		}
		if (error instanceof UpstreamAuthError) {
			console.warn("Upstream sign-in failed", error.message, error.cause);
			return redirect(authorizationErrorRedirect(authRequest, "server_error", "Sign-in with the identity provider failed."), headers);
		}
		throw error;
	}
});

async function finishBrowserLogin(c: WebContext, pending: { nonce: string; verifier: string; returnTo: string }): Promise<Response> {
	const url = new URL(c.req.url);
	const headers = new Headers();
	headers.append("Set-Cookie", clearCookieHeader(LOGIN_COOKIE));
	const code = url.searchParams.get("code");
	if (url.searchParams.get("error") || !code) {
		return htmlResponse(page("Sign-in cancelled", html`<h1>Sign-in cancelled</h1><p><a href="/login">Try again</a></p>`), { status: 400, headers });
	}
	try {
		const config = accessConfig(c.env);
		const idToken = await exchangeCode(config, { code, redirectUri: upstreamRedirectUri(url.origin), codeVerifier: pending.verifier });
		const identity = await verifyIdToken(config, idToken, { nonce: pending.nonce });
		const { user } = await upsertUserOnLogin(c.env, { email: identity.email, displayName: identity.name });
		headers.append("Set-Cookie", await createSessionCookie(c.env, user));
		return redirect(safeReturnTo(pending.returnTo), headers);
	} catch (error) {
		if (error instanceof AppError && error.code === "forbidden") {
			return htmlResponse(page("Sign-in refused", html`<h1>Sign-in refused</h1><p>${error.message}</p>`), { status: 403, headers });
		}
		if (error instanceof UpstreamAuthError) {
			console.warn("Upstream sign-in failed", error.message, error.cause);
			return htmlResponse(page("Sign-in failed", html`<h1>Sign-in failed</h1><p>The identity provider response could not be verified.</p>`), { status: 502, headers });
		}
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Browser login / logout

function devLoginPage(c: WebContext, returnTo: string, error?: string): SafeHtml {
	return page(
		"Sign in",
		html`<h1>Sign in to skillshare</h1>
<div class="warn"><strong>Dev sign-in.</strong> AUTH_MODE=dev: no password, just type an email in ${domainsHint(c.env)}.</div>
<form method="post" action="/login">
<input type="hidden" name="return_to" value="${returnTo}">
<label for="email">Email</label>
<input id="email" type="email" name="email" required autocomplete="email">
${error ? html`<p class="warn">${error}</p>` : ""}
<div class="actions"><button class="primary" type="submit">Sign in</button></div>
</form>`,
	);
}

authRoutes.get("/login", async (c) => {
	const refused = devRefusal(c);
	if (refused) return refused;
	const returnTo = safeReturnTo(c.req.query("return_to"));
	if (await readSessionUser(c.req.raw, c.env)) return redirect(returnTo);
	if (isDevMode(c)) return htmlResponse(devLoginPage(c, returnTo));

	const config = accessConfig(c.env);
	const pkce = await createPkcePair();
	const state = randomToken(24);
	const nonce = randomToken(16);
	const headers = new Headers();
	headers.append("Set-Cookie", await createLoginCookie(c.env, { state, nonce, verifier: pkce.verifier, returnTo }));
	const origin = new URL(c.req.url).origin;
	return redirect(buildAuthorizeUrl(config, { redirectUri: upstreamRedirectUri(origin), state, nonce, codeChallenge: pkce.challenge }), headers);
});

authRoutes.post("/login", async (c) => {
	if (!isSameOriginPost(c.req.raw)) return errorPage(403, "Forbidden", "Cross-site form submission refused.");
	const refused = devRefusal(c);
	if (refused) return refused;
	if (!isDevMode(c)) return errorPage(405, "Method not allowed", "Sign in through /login.");
	const form = await c.req.formData();
	const returnTo = safeReturnTo(String(form.get("return_to") ?? "/"));
	try {
		const { user } = await upsertUserOnLogin(c.env, { email: String(form.get("email") ?? "") });
		const headers = new Headers();
		headers.append("Set-Cookie", await createSessionCookie(c.env, user));
		return redirect(returnTo, headers);
	} catch (error) {
		if (!(error instanceof AppError)) throw error;
		return htmlResponse(devLoginPage(c, returnTo, error.message), { status: 403 });
	}
});

authRoutes.post("/logout", (c) => {
	if (!isSameOriginPost(c.req.raw)) return errorPage(403, "Forbidden", "Cross-site form submission refused.");
	const headers = new Headers();
	headers.append("Set-Cookie", clearCookieHeader(SESSION_COOKIE));
	return redirect(accessEdgeConfig(c.env) ? "/cdn-cgi/access/logout" : "/", headers);
});
