import { publicOrigin } from "./config.ts";
import type { Db, UserRow } from "./db.ts";

/** The authenticated user, as every service sees it. */
export interface User {
	id: string;
	/** Normalized (lowercased, trimmed) email. */
	email: string;
	/** Stable namespace handle (no "@"). */
	handle: string;
	displayName: string | null;
}

/**
 * Everything a service needs, built once per request (REST) or tool call (MCP).
 * Services are plain functions `(ctx: AppContext, input) => Promise<output>`;
 * see src/services/README.md.
 */
export interface AppContext {
	env: Env;
	user: User;
	db: Db;
	/**
	 * Origin (no trailing slash) for links the services hand out: signed bundle
	 * URLs, confirmation URLs, invite links. PUBLIC_URL's origin, except with dev
	 * auth active, where it is the origin the client actually talks to (the same
	 * rule as the OAuth resource, see `serviceOrigin`), so localhost on any port
	 * and `tailscale serve` URLs all get links that work.
	 */
	origin: string;
}

export function createAppContext(env: Env, user: User, origin: string = publicOrigin(env)): AppContext {
	return { env, user, db: env.DB, origin };
}

export function userFromRow(row: UserRow): User {
	return { id: row.id, email: row.email, handle: row.handle, displayName: row.display_name };
}
