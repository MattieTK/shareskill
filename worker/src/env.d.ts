// Ambient additions to the Env type generated from cloudflare.config.ts
// (.cloudflare/types/index.d.ts). Keep this file free of top-level imports so
// it stays a global declaration file.

declare namespace Cloudflare {
	interface Env {
		/**
		 * Second safety rail for AUTH_MODE=dev: must equal "i-understand".
		 * Declared in cloudflare.config.ts only outside "production" mode and set
		 * locally (.dev.vars or the vitest config), so it is never deployed.
		 * Optional here so code typechecks against the production Env too.
		 */
		DEV_AUTH_ACK?: string;
		/** Injected by @cloudflare/workers-oauth-provider into the env its handlers receive. */
		OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
	}
}
