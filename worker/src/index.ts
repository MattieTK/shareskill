import type { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { providerFor, resourceFor } from "./auth/provider.ts";
import { SkillshareMcp } from "./mcp/agent.ts";

// Durable Object classes must be exported from the entrypoint (see `exports`
// in cloudflare.config.ts). Keep other exports out of this module: every named
// export of a Worker entrypoint is treated as an entrypoint.
export { SkillshareMcp };

export default {
	async fetch(request, env, ctx): Promise<Response> {
		let provider: OAuthProvider<Env>;
		try {
			provider = providerFor(resourceFor(request, env));
		} catch (error) {
			console.error("OAuth provider configuration error", error);
			return new Response(
				"skillshare is misconfigured: PUBLIC_URL must be an https URL (http is only accepted on localhost/127.0.0.1). " +
					"Over a tailnet, use `tailscale serve` so the dev server is reached over https.",
				{ status: 500 },
			);
		}
		// The provider stores its helpers on env.OAUTH_PROVIDER; give each request
		// its own env object so helpers built for another origin never leak in.
		return provider.fetch(request, { ...env }, ctx);
	},
} satisfies ExportedHandler<Env>;
