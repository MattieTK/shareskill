import { authMode, publicOrigin } from "../config.ts";

/**
 * Dev auth (docs/SPEC.md §4): with AUTH_MODE=dev the upstream Access step is
 * replaced by a form where you type an email (still checked against
 * COMPANY_DOMAINS). Safety rails, all required:
 *
 * 1. AUTH_MODE=dev. cloudflare.config.ts only sets it outside "production"
 *    mode, so `cf deploy` ships AUTH_MODE=access.
 * 2. DEV_AUTH_ACK=i-understand. cloudflare.config.ts declares this secret only
 *    outside "production" mode; the value comes from .dev.vars / the test
 *    config and is never deployed.
 * 3. The request host is localhost, 127.0.0.1, ::1 or a *.ts.net (tailnet) name.
 *    On Cloudflare a deployed Worker only receives its own hostnames.
 * 4. PUBLIC_URL's host passes the same host check.
 *
 * If AUTH_MODE=dev and any rail fails, sign-in is refused outright; it never
 * falls back to Access.
 */

export const DEV_AUTH_ACK_VALUE = "i-understand";

export type DevAuthState = { mode: "access" } | { mode: "dev"; allowed: true } | { mode: "dev"; allowed: false; reason: string };

export function isDevHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".ts.net");
}

export function devAuthState(env: Env, request: Request): DevAuthState {
	if (authMode(env) !== "dev") return { mode: "access" };
	if (env.DEV_AUTH_ACK !== DEV_AUTH_ACK_VALUE) {
		return { mode: "dev", allowed: false, reason: `AUTH_MODE=dev also requires DEV_AUTH_ACK=${DEV_AUTH_ACK_VALUE} (set it in .dev.vars).` };
	}
	const requestHost = new URL(request.url).hostname;
	if (!isDevHost(requestHost)) {
		return { mode: "dev", allowed: false, reason: `Dev sign-in only runs on localhost, 127.0.0.1 or a *.ts.net host, not ${requestHost}.` };
	}
	let publicHost: string;
	try {
		publicHost = new URL(env.PUBLIC_URL).hostname;
	} catch {
		return { mode: "dev", allowed: false, reason: "PUBLIC_URL is not a valid URL." };
	}
	if (!isDevHost(publicHost)) {
		return { mode: "dev", allowed: false, reason: `Dev sign-in refuses to run with a non-local PUBLIC_URL (${publicHost}).` };
	}
	return { mode: "dev", allowed: true };
}

/**
 * The origin this deployment is reached at for `request`: PUBLIC_URL's origin
 * in production; with dev auth active, the request's own origin (so one local
 * instance works at http://localhost:<any port> and through `tailscale serve`).
 * Used as the OAuth resource (token audience) and as the base of every link
 * the services hand out (`AppContext.origin`).
 */
export function serviceOrigin(request: Request, env: Env): string {
	const dev = devAuthState(env, request);
	if (dev.mode === "dev" && dev.allowed) return new URL(request.url).origin;
	return publicOrigin(env);
}

/**
 * The link origin for an MCP session, from the grant props: the origin the
 * token was issued for (its OAuth resource) when dev auth is on and it is a
 * dev host; PUBLIC_URL's origin otherwise.
 */
export function originFromGrant(env: Env, grantOrigin: unknown): string {
	if (authMode(env) === "dev" && env.DEV_AUTH_ACK === DEV_AUTH_ACK_VALUE && typeof grantOrigin === "string") {
		try {
			const url = new URL(grantOrigin);
			if (isDevHost(url.hostname)) return url.origin;
		} catch {
			// fall through
		}
	}
	return publicOrigin(env);
}
