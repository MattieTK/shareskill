import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { createSessionCookie } from "../src/auth/session.ts";
import { createAppContext, userFromRow, type AppContext, type User } from "../src/context.ts";
import { first, newId, nowIso, run, type UserRow, type Visibility } from "../src/db.ts";
import { decideConfirmation, loadConfirmationById } from "../src/services/confirmations.ts";
import { setEmailSender, type OutboundEmail } from "../src/services/invites.ts";
import { ORIGIN, signIn, workerFetch } from "./helpers.ts";

/** Helpers for the sharing / confirmation / transfer tests. */

let counter = 0;
/** A unique company email for this test file run. */
export function uniqueEmail(prefix: string, domain = "example.com"): string {
	counter += 1;
	return `${prefix}-${counter}-${Math.random().toString(36).slice(2, 8)}@${domain}`;
}

/** Inserts a user row directly (no OAuth). */
export async function createUser(email: string, displayName: string | null = null): Promise<User> {
	const id = newId();
	const handle = email.split("@")[0]!.replace(/[^a-z0-9-]/g, "-").slice(0, 60);
	await run(env.DB, "INSERT INTO users (id, email, handle, display_name, created_at) VALUES (?, ?, ?, ?, ?)", id, email, handle, displayName, nowIso());
	return { id, email, handle, displayName };
}

export async function userByEmail(email: string): Promise<User> {
	const row = await first<UserRow>(env.DB, "SELECT * FROM users WHERE email = ?", email);
	expect(row, `user ${email}`).toBeTruthy();
	return userFromRow(row!);
}

/** Signs in through OAuth (creates the user) and returns the token plus the user. */
export async function signInUser(email: string): Promise<{ token: string; user: User; ctx: AppContext }> {
	const { accessToken } = await signIn(email);
	const user = await userByEmail(email);
	return { token: accessToken, user, ctx: createAppContext(env, user) };
}

export function ctxFor(user: User): AppContext {
	return createAppContext(env, user);
}

export interface TestSkill {
	id: string;
	uuid: string;
	r2Keys: string[];
}

/** Inserts a skill (owned by `owner`, in their namespace) with `versions` versions and their R2 bundles. */
export async function createSkill(owner: User, name: string, options: { visibility?: Visibility; versions?: number } = {}): Promise<TestSkill> {
	const uuid = newId();
	const now = nowIso();
	const versions = options.versions ?? 1;
	await run(
		env.DB,
		"INSERT INTO skills (id, owner_id, name, namespace_handle, description, visibility, latest_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		uuid,
		owner.id,
		name,
		owner.handle,
		`Test skill ${name}`,
		options.visibility ?? "private",
		versions,
		now,
		now,
	);
	const r2Keys: string[] = [];
	for (let version = 1; version <= versions; version++) {
		const sha = "a".repeat(63) + String(version % 10);
		const key = `bundles/${uuid}/${version}/${sha}.tar.gz`;
		r2Keys.push(key);
		await env.BUNDLES.put(key, `bundle ${version}`);
		await run(
			env.DB,
			"INSERT INTO skill_versions (skill_id, version, sha256, size_bytes, file_count, manifest_json, frontmatter_json, r2_key, published_by, created_at) VALUES (?, ?, ?, 10, 1, '[]', '{}', ?, ?, ?)",
			uuid,
			version,
			sha,
			key,
			owner.id,
			now,
		);
	}
	return { id: `@${owner.handle}/${name}`, uuid, r2Keys };
}

/** Captures outgoing emails instead of using the EMAIL binding. Call `restore()` when done. */
export function captureEmails(options: { fail?: boolean } = {}): { sent: OutboundEmail[]; restore: () => void } {
	const sent: OutboundEmail[] = [];
	setEmailSender(async (_env, message) => {
		if (options.fail) throw Object.assign(new Error("boom"), { code: "E_DELIVERY_FAILED" });
		sent.push(message);
	});
	return { sent, restore: () => setEmailSender(null) };
}

/** Confirms (or cancels) a URL-flow confirmation as its user, bypassing the browser page. */
export async function decideById(user: User, confirmationId: string, decision: "confirm" | "cancel" = "confirm"): Promise<void> {
	const ctx = ctxFor(user);
	const loaded = await loadConfirmationById(ctx, confirmationId);
	expect(loaded).toBeTruthy();
	await decideConfirmation(ctx, loaded!, decision);
}

/** `Cookie` header value with a browser session for `user`. */
export async function sessionCookie(user: User): Promise<string> {
	const setCookie = await createSessionCookie(env, user);
	return setCookie.split(";")[0]!;
}

/** Path of a confirmation URL (`/confirm/<token>`). */
export function confirmPath(url: string): string {
	const parsed = new URL(url);
	expect(parsed.pathname).toMatch(/^\/confirm\/[A-Za-z0-9_-]{43}$/);
	return parsed.pathname;
}

export async function openConfirmPage(url: string, user: User): Promise<Response> {
	return workerFetch(confirmPath(url), { headers: { Cookie: await sessionCookie(user), Accept: "text/html" } });
}

export function csrfFrom(html: string): string {
	const match = /name="csrf" value="([^"]+)"/.exec(html);
	expect(match, "csrf field").toBeTruthy();
	return match![1]!;
}

/** Full browser confirmation: GET the page (session cookie), then POST the decision with its CSRF token. */
export async function confirmInBrowser(url: string, user: User, decision: "confirm" | "cancel" = "confirm"): Promise<Response> {
	const pageResponse = await openConfirmPage(url, user);
	expect(pageResponse.status).toBe(200);
	const csrf = csrfFrom(await pageResponse.text());
	return workerFetch(confirmPath(url), {
		method: "POST",
		headers: { Cookie: await sessionCookie(user), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ csrf, decision }),
	});
}

export async function auditActions(skillUuid: string): Promise<string[]> {
	const { results } = await env.DB.prepare("SELECT action FROM audit_log WHERE skill_id = ? ORDER BY at, rowid").bind(skillUuid).all<{ action: string }>();
	return results.map((row) => row.action);
}

export function jsonBody<T = Record<string, unknown>>(init: { body?: unknown; method?: string } = {}): RequestInit {
	return {
		method: init.method ?? "POST",
		headers: { "Content-Type": "application/json" },
		body: init.body === undefined ? undefined : JSON.stringify(init.body as T),
	};
}
