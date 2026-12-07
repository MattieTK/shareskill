import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Per-company settings. A company deploying shareskill edits this block
 * (or overrides the values locally in `.dev.vars`). See README.md.
 */
const company = {
	/** Comma-separated email domains allowed to sign in and to receive shares. */
	COMPANY_DOMAINS: "example.com",
	/** Comma-separated emails that can open /admin (aggregate statistics only). */
	ADMIN_EMAILS: "",
	/** Sender address for invite emails. Its domain must be onboarded to Email Service. */
	INVITE_FROM: "shareskill@example.com",
	/** Public origin of the deployed Worker (no trailing slash). */
	PUBLIC_URL: "https://shareskill.example.com",
	/** JSON array of {id, regex, description} for company-internal token formats. */
	EXTRA_SECRET_PATTERNS: "[]",
	/**
	 * Optional Cloudflare Access edge auth (self-hosted Access app with Managed OAuth).
	 * When both are set in production, the Worker verifies `Cf-Access-Jwt-Assertion`
	 * instead of running its own OAuthProvider + Access for SaaS OIDC flow.
	 */
	ACCESS_TEAM_DOMAIN: "",
	ACCESS_EDGE_AUD: "",
};

/** The origin `cf dev` serves on (Vite's default port). */
const DEV_PUBLIC_URL = "http://localhost:5173";

/**
 * Fixed ID for the *local* D1 simulation only, so `cf d1 migrations apply`
 * (which accepts only database IDs) can target it: see the db:migrate:local
 * script in package.json. Deploys omit the ID and let `cf deploy` provision.
 */
const LOCAL_D1_ID = "00000000-0000-4000-8000-000000000001";

/**
 * Environment overrides for the vars above, read when the config is evaluated:
 *
 * - `cf dev` ("development"): `SHARESKILL_DEV_<VAR>`, e.g.
 *   `SHARESKILL_DEV_COMPANY_DOMAINS=acme.com pnpm dev`, or
 *   `SHARESKILL_DEV_AUTH_MODE=access` to try the real Access flow. (`.dev.vars`
 *   can't do this: it only supplies declared secrets, never these text vars.)
 * - `cf deploy` / `cf build` ("production"): `SHARESKILL_<VAR>`, e.g.
 *   `SHARESKILL_COMPANY_DOMAINS=acme.com SHARESKILL_DOMAIN=shareskill.acme.com cf deploy`,
 *   so a company can keep its settings in its deploy environment instead of
 *   committing them. `AUTH_MODE` can never be overridden in production.
 *   Two production-only extras: `SHARESKILL_DOMAIN` (custom domains) and
 *   `SHARESKILL_WORKER_NAME` (the Worker name; see workerName below).
 * - vitest ("test"): no overrides, so tests are hermetic.
 */
type OverridableVar = keyof typeof company | "AUTH_MODE";
function envOverride(mode: string, name: OverridableVar): string | undefined {
	const prefix = mode === "development" ? "SHARESKILL_DEV_" : mode === "production" && name !== "AUTH_MODE" ? "SHARESKILL_" : undefined;
	if (!prefix) return undefined;
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	const value = env?.[`${prefix}${name}`];
	return value === undefined || value === "" ? undefined : value;
}

/** The default Worker name. Auto-provisioned D1/R2/KV resources are named after it. */
const DEFAULT_WORKER_NAME = "shareskill";

/**
 * Worker name for production, from `SHARESKILL_WORKER_NAME`. Deployments created
 * before the rename (Worker `skillshare`) must set `SHARESKILL_WORKER_NAME=skillshare`
 * to keep deploying to that Worker and its existing D1/R2/KV; otherwise `cf deploy`
 * creates a new `shareskill` Worker with new, empty resources. Ignored outside
 * production so `cf dev` and vitest stay hermetic.
 */
function workerName(mode: string): string {
	if (mode !== "production") return DEFAULT_WORKER_NAME;
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.SHARESKILL_WORKER_NAME?.trim() || DEFAULT_WORKER_NAME;
}

/** Custom domain(s) for production, from `SHARESKILL_DOMAIN` (comma-separated). */
function productionDomains(mode: string): string[] {
	if (mode !== "production") return [];
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return (env?.SHARESKILL_DOMAIN ?? "").split(",").map((d) => d.trim()).filter(Boolean);
}

export default defineConfig(({ mode }) => {
	// `cf deploy` / `cf build` evaluate this config in "production" mode, `cf dev`
	// in "development" and vitest in "test". Dev auth can only ever be switched on
	// outside production, and it additionally needs DEV_AUTH_ACK=i-understand
	// (from .dev.vars, never deployed) plus a localhost/*.ts.net request host.
	const local = mode === "development" || mode === "test";
	const dev = (name: OverridableVar, fallback: string): string => envOverride(mode ?? "", name) ?? fallback;
	const domains = productionDomains(mode ?? "");
	const name = workerName(mode ?? "");

	return {
		worker: {
			name,
			compatibilityDate: "2026-10-23",
			// nodejs_compat: required by the Agents SDK / MCP SDK.
			// global_fetch_strictly_public: required for OAuth Client ID Metadata Documents (SSRF protection).
			compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
			entrypoint,
			observability: { enabled: true },
			...(domains.length ? { domains } : {}),
			exports: {
				// Former McpAgent sessions; an unused SQLite-backed stub (src/mcp/agent.ts).
				// `SkillshareMcp` is a legacy name kept from before the skillshare →
				// shareskill rename: renaming a deployed Durable Object class needs its own
				// migration (`renamed_classes`), so it is deliberately not renamed here.
				SkillshareMcp: exports.durableObject({ storage: "sqlite" }),
			},
			env: {
				// Resources. No IDs: `cf deploy` provisions them automatically on first
				// deploy (named after the Worker), and `cf dev` / vitest use local
				// simulations under .cloudflare/state. Add `id`/`name` to bind to
				// resources that already exist.
				DB: bindings.d1(local ? { id: LOCAL_D1_ID } : {}),
				BUNDLES: bindings.r2(),
				OAUTH_KV: bindings.kv(),
				MCP_OBJECT: bindings.durableObject({ worker: name, exportName: "SkillshareMcp" }),
				EMAIL: bindings.sendEmail(),

				// Vars (§11).
				COMPANY_DOMAINS: bindings.text<string>(dev("COMPANY_DOMAINS", company.COMPANY_DOMAINS)),
				ADMIN_EMAILS: bindings.text<string>(dev("ADMIN_EMAILS", company.ADMIN_EMAILS)),
				INVITE_FROM: bindings.text<string>(dev("INVITE_FROM", company.INVITE_FROM)),
				PUBLIC_URL: bindings.text<string>(dev("PUBLIC_URL", local ? DEV_PUBLIC_URL : company.PUBLIC_URL)),
				AUTH_MODE: bindings.text<"access" | "dev">(dev("AUTH_MODE", local ? "dev" : "access") as "access" | "dev"),
				EXTRA_SECRET_PATTERNS: bindings.text<string>(dev("EXTRA_SECRET_PATTERNS", company.EXTRA_SECRET_PATTERNS)),
				ACCESS_TEAM_DOMAIN: bindings.text<string>(dev("ACCESS_TEAM_DOMAIN", company.ACCESS_TEAM_DOMAIN)),
				ACCESS_EDGE_AUD: bindings.text<string>(dev("ACCESS_EDGE_AUD", company.ACCESS_EDGE_AUD)),

				// Secrets (§11). Locally they come from .dev.vars (see .dev.vars.example).
				ACCESS_CLIENT_ID: bindings.secret(),
				ACCESS_CLIENT_SECRET: bindings.secret(),
				ACCESS_TOKEN_URL: bindings.secret(),
				ACCESS_AUTHORIZATION_URL: bindings.secret(),
				ACCESS_JWKS_URL: bindings.secret(),
				COOKIE_ENCRYPTION_KEY: bindings.secret(),
				BUNDLE_URL_SIGNING_KEY: bindings.secret(),

				// Dev-auth acknowledgement (src/auth/dev.ts). Declared only outside
				// production so `cf dev` loads it from .dev.vars (undeclared .dev.vars
				// entries are ignored once secrets are declared); a production build
				// never has this binding at all.
				...(local ? { DEV_AUTH_ACK: bindings.secret() } : {}),
			},
		},
	};
});
