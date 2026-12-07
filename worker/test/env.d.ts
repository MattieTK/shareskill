declare namespace Cloudflare {
	interface Env {
		/** Test-only binding from vitest.config.ts: the parsed migrations/ directory. */
		TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
	}
}
