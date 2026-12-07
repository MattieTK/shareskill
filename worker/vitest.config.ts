import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Worker tests run inside workerd via @cloudflare/vitest-plugin, with the
 * bindings from cloudflare.config.ts (evaluated in "test" mode, so
 * AUTH_MODE=dev) and local simulations of D1, KV, R2 and the MCP Durable
 * Object. Storage is isolated per test file. The values below override
 * anything in a developer's .dev.vars so the suite is hermetic.
 */
export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			config: true,
			remoteBindings: false,
			miniflare: {
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url))),
					COMPANY_DOMAINS: "example.com,example.org",
					ADMIN_EMAILS: "admin@example.com",
					PUBLIC_URL: "http://localhost",
					DEV_AUTH_ACK: "i-understand",
					COOKIE_ENCRYPTION_KEY: "test-cookie-key-0123456789abcdef0123456789abcdef",
					BUNDLE_URL_SIGNING_KEY: "test-bundle-key-0123456789abcdef0123456789abcdef",
					ACCESS_CLIENT_ID: "test-access-client",
					ACCESS_CLIENT_SECRET: "test-access-secret",
					ACCESS_AUTHORIZATION_URL: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/test-access-client/authorization",
					ACCESS_TOKEN_URL: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/test-access-client/token",
					ACCESS_JWKS_URL: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/test-access-client/jwks",
				},
			},
		})),
	],
	test: {
		setupFiles: ["./test/setup.ts"],
	},
});
