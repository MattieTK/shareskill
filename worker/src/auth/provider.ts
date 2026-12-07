import { OAuthProvider, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { apiApp } from "../api/app.ts";
import { mcpHandler } from "../mcp/server.ts";
import { webApp } from "../web/app.ts";
import { serviceOrigin } from "./dev.ts";

/**
 * @cloudflare/workers-oauth-provider in its combined role (one Worker is both
 * the authorization server and the protected resource). Requests under /mcp
 * and /api/v1 need a bearer token it issued; everything else goes to the web
 * app (sign-in, consent, landing, browser pages).
 */

export const OAUTH_ENDPOINTS = {
	authorize: "/authorize",
	token: "/oauth/token",
	register: "/oauth/register",
} as const;

export function providerOptions(resource: string): OAuthProviderOptions<Env> {
	return {
		apiHandlers: {
			// Bearer-protected MCP endpoint (Streamable HTTP, stateless; both protocol eras).
			"/mcp": mcpHandler,
			"/api/v1": { fetch: (request, env, ctx) => apiApp.fetch(request, env, ctx) },
		},
		defaultHandler: { fetch: (request, env, ctx) => webApp.fetch(request, env, ctx) },
		authorizeEndpoint: OAUTH_ENDPOINTS.authorize,
		tokenEndpoint: OAUTH_ENDPOINTS.token,
		// Dynamic Client Registration (RFC 7591): MCP clients and the CLI register themselves.
		clientRegistrationEndpoint: OAUTH_ENDPOINTS.register,
		// Client ID Metadata Documents, which current MCP clients prefer over DCR
		// (needs the global_fetch_strictly_public compatibility flag).
		clientIdMetadataDocumentEnabled: true,
		// One resource for the whole Worker: the bare origin covers /mcp and
		// /api/v1, so the provider can protect both and one token works on both.
		resourceMetadata: { resource, resource_name: "skillshare" },
	};
}

/**
 * The OAuth resource (token audience). In production it is always PUBLIC_URL's
 * origin. With dev auth active it is the request's own origin, so one local
 * instance works at http://localhost:<port> and through `tailscale serve`
 * (https://<machine>.<tailnet>.ts.net).
 */
export function resourceFor(request: Request, env: Env): string {
	return serviceOrigin(request, env);
}

const providers = new Map<string, OAuthProvider<Env>>();

export function providerFor(resource: string): OAuthProvider<Env> {
	let provider = providers.get(resource);
	if (!provider) {
		provider = new OAuthProvider<Env>(providerOptions(resource));
		providers.set(resource, provider);
	}
	return provider;
}
