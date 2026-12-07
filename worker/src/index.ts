import type { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { apiApp } from "./api/app.ts";
import { AccessEdgeAuthError, accessEdgeConfig, resolveAccessEdgeUser, setAccessEdgeUser } from "./auth/access-edge.ts";
import { serviceOrigin } from "./auth/dev.ts";
import { providerFor, resourceFor } from "./auth/provider.ts";
import { propsForUser, type AuthProps } from "./auth/users.ts";
import { authMode } from "./config.ts";
import { errorBody } from "./errors.ts";
import { SkillshareMcp } from "./mcp/agent.ts";
import { mcpHandler } from "./mcp/server.ts";
import { webApp } from "./web/app.ts";
import { errorPage } from "./web/html.ts";

// Durable Object classes must be exported from the entrypoint (see `exports`
// in cloudflare.config.ts). Keep other exports out of this module: every named
// export of a Worker entrypoint is treated as an entrypoint. `SkillshareMcp` is a
// legacy (pre-rename) class name, kept because renaming a deployed DO class
// needs a migration; see src/mcp/agent.ts.
export { SkillshareMcp };

function edgeAuthErrorResponse(request: Request, error: AccessEdgeAuthError): Response {
	const pathname = new URL(request.url).pathname;
	if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
		return Response.json(
			{ jsonrpc: "2.0", id: null, error: { code: -32001, message: error.message } },
			{ status: error.status },
		);
	}
	if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) {
		return Response.json(errorBody(error.status === 403 ? "forbidden" : "unauthorized", error.message), { status: error.status });
	}
	const accept = request.headers.get("Accept") ?? "";
	if (accept.includes("text/html")) {
		return errorPage(error.status, error.status === 403 ? "Sign-in refused" : "Sign-in required", error.message);
	}
	return new Response(error.message, { status: error.status, headers: { "Cache-Control": "no-store" } });
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const edgeConfig = authMode(env) !== "dev" ? accessEdgeConfig(env) : null;
		if (edgeConfig) {
			let user;
			try {
				user = await resolveAccessEdgeUser(request, env, ctx, edgeConfig);
			} catch (error) {
				if (error instanceof AccessEdgeAuthError) return edgeAuthErrorResponse(request, error);
				throw error;
			}
			setAccessEdgeUser(request, user);
			const origin = serviceOrigin(request, env);
			const ctxWithProps = ctx as ExecutionContext & { props?: AuthProps };
			ctxWithProps.props = propsForUser(user, origin);

			const pathname = new URL(request.url).pathname;
			if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
				return mcpHandler.fetch(request, env, ctxWithProps);
			}
			if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) {
				return apiApp.fetch(request, env, ctxWithProps);
			}
			return webApp.fetch(request, env, ctxWithProps);
		}

		let provider: OAuthProvider<Env>;
		try {
			provider = providerFor(resourceFor(request, env));
		} catch (error) {
			console.error("OAuth provider configuration error", error);
			return new Response(
				"shareskill is misconfigured: PUBLIC_URL must be an https URL (http is only accepted on localhost/127.0.0.1). " +
					"Over a tailnet, use `tailscale serve` so the dev server is reached over https.",
				{ status: 500 },
			);
		}
		// The provider stores its helpers on env.OAUTH_PROVIDER; give each request
		// its own env object so helpers built for another origin never leak in.
		return provider.fetch(request, { ...env }, ctx);
	},
} satisfies ExportedHandler<Env>;
