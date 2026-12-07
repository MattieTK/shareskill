import { HANDLE_MAX_LENGTH, handleFromEmail, handleWithSuffix, normalizeEmail } from "@shareskill/core";
import { auditStatement } from "../audit.ts";
import { isCompanyEmail } from "../config.ts";
import { createAppContext, userFromRow, type User } from "../context.ts";
import { all, batch, first, newId, nowIso, run, stmt, type UserRow } from "../db.ts";
import { AppError } from "../errors.ts";

/** What the OAuth grant stores (docs/SPEC.md §4). Encrypted by the provider; handed to /mcp and /api/v1. */
export interface AuthProps extends Record<string, unknown> {
	userId: string;
	email: string;
	handle: string;
	/** The origin the grant was issued at (its OAuth resource); used for links in MCP sessions under dev auth. */
	origin?: string;
}

export function propsForUser(user: User, origin?: string): AuthProps {
	return { userId: user.id, email: user.email, handle: user.handle, ...(origin ? { origin } : {}) };
}

export function isAuthProps(value: unknown): value is AuthProps {
	if (!value || typeof value !== "object") return false;
	const props = value as Record<string, unknown>;
	return typeof props.userId === "string" && typeof props.email === "string" && typeof props.handle === "string";
}

/**
 * Handle rule (docs/SPEC.md §4): the email local part, lowercased, with every
 * character outside [a-z0-9-] replaced by "-". Collisions get a numeric
 * suffix in `upsertUserOnLogin` ("jane-doe-2").
 *
 * Uses the shared rule from @shareskill/core (`handleFromEmail`), which caps
 * the base at HANDLE_BASE_MAX_LENGTH (48) so a suffixed handle always fits
 * HANDLE_MAX_LENGTH (64), the one handle limit shared by core, the API
 * schemas and the users.handle CHECK.
 */
export function handleBaseFromEmail(email: string): string {
	return handleFromEmail(normalizeEmail(email)) || "user";
}

/** Picks `base`, or `base-N` with the smallest N >= 2 that is free. */
export function pickHandle(base: string, taken: Iterable<string>): string {
	const used = new Set(taken);
	for (let n = 1; ; n++) {
		const candidate = handleWithSuffix(base, n);
		if (candidate.length > HANDLE_MAX_LENGTH) throw new Error(`Handle ${candidate} exceeds ${HANDLE_MAX_LENGTH} characters`);
		if (!used.has(candidate)) return candidate;
	}
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function isUniqueViolation(error: unknown, column: string): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("UNIQUE constraint failed") && message.includes(column);
}

export interface LoginIdentity {
	/** Raw email from the upstream identity (normalized here). */
	email: string;
	displayName?: string | null;
}

/**
 * Called on every successful login (Access or dev). Enforces COMPANY_DOMAINS,
 * creates the user on first login (allocating a permanent handle), and
 * refreshes `last_seen_at` / `display_name` otherwise.
 */
export async function upsertUserOnLogin(env: Env, identity: LoginIdentity): Promise<{ user: User; created: boolean }> {
	const email = normalizeEmail(identity.email);
	if (!isCompanyEmail(env, email)) {
		throw new AppError("forbidden", "This email address is not in one of the company's domains.");
	}
	const displayName = identity.displayName?.trim() || null;
	const now = nowIso();

	for (let attempt = 0; attempt < 5; attempt++) {
		const existing = await first<UserRow>(env.DB, "SELECT * FROM users WHERE email = ?", email);
		if (existing) {
			await run(
				env.DB,
				"UPDATE users SET last_seen_at = ?, display_name = COALESCE(?, display_name) WHERE id = ?",
				now,
				displayName,
				existing.id,
			);
			const user = userFromRow({ ...existing, last_seen_at: now, display_name: displayName ?? existing.display_name });
			await auditStatement(createAppContext(env, user), "user.login").run();
			return { user, created: false };
		}

		const base = handleBaseFromEmail(email);
		const taken = await all<{ handle: string }>(
			env.DB,
			"SELECT handle FROM users WHERE handle = ? OR handle LIKE ? ESCAPE '\\'",
			base,
			`${escapeLike(base)}-%`,
		);
		const user: User = {
			id: newId(),
			email,
			handle: pickHandle(base, taken.map((row) => row.handle)),
			displayName,
		};
		try {
			await batch(env.DB, [
				stmt(
					env.DB,
					"INSERT INTO users (id, email, handle, display_name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
					user.id,
					user.email,
					user.handle,
					user.displayName,
					now,
					now,
				),
				auditStatement(createAppContext(env, user), "user.created", { detail: { handle: user.handle } }),
			]);
			return { user, created: true };
		} catch (error) {
			// A concurrent first login won the race for this email or handle: retry.
			if (isUniqueViolation(error, "users.email") || isUniqueViolation(error, "users.handle")) continue;
			throw error;
		}
	}
	throw new AppError("conflict", "Could not allocate a user handle; please retry.");
}

/** Loads the user behind a set of grant props. Null if the user no longer exists. */
export async function loadUser(env: Env, userId: string): Promise<User | null> {
	const row = await first<UserRow>(env.DB, "SELECT * FROM users WHERE id = ?", userId);
	return row ? userFromRow(row) : null;
}

/** Cheap, throttled `last_seen_at` refresh (at most one write per user per 10 minutes). */
export async function touchLastSeen(env: Env, userId: string): Promise<void> {
	const now = new Date();
	const threshold = new Date(now.getTime() - 10 * 60_000).toISOString();
	await run(
		env.DB,
		"UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
		now.toISOString(),
		userId,
		threshold,
	);
}
