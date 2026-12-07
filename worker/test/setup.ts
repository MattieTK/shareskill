import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before every test file: applies migrations/ to the file's isolated D1.
// applyD1Migrations is idempotent (it records applied files in d1_migrations).
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
