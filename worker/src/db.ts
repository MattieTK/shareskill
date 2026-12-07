/**
 * Thin typed helpers over D1 plus the row types for the schema in
 * migrations/0001_initial.sql. No ORM: write SQL, bind with `?`, read typed rows.
 *
 *   const user = await first<UserRow>(ctx.db, "SELECT * FROM users WHERE id = ?", id);
 *   await batch(ctx.db, [stmt(ctx.db, "INSERT ...", a, b), auditStatement(ctx, "skill.created", {...})]);
 *
 * D1 runs each `batch` as one transaction; use it whenever several writes must
 * land together (e.g. a state change plus its audit row).
 */

export type Db = D1Database;
export type SqlValue = string | number | null | ArrayBuffer | Uint8Array | boolean;

/** Prepared statement with params bound, for `batch`. */
export function stmt(db: Db, sql: string, ...params: SqlValue[]): D1PreparedStatement {
	const prepared = db.prepare(sql);
	return params.length ? prepared.bind(...params.map(toD1Value)) : prepared;
}

/** First row or null. */
export async function first<T>(db: Db, sql: string, ...params: SqlValue[]): Promise<T | null> {
	return (await stmt(db, sql, ...params).first<T>()) ?? null;
}

/** All rows. */
export async function all<T>(db: Db, sql: string, ...params: SqlValue[]): Promise<T[]> {
	const { results } = await stmt(db, sql, ...params).all<T>();
	return results;
}

/** Runs a write; returns `meta.changes` (rows affected). */
export async function run(db: Db, sql: string, ...params: SqlValue[]): Promise<number> {
	const result = await stmt(db, sql, ...params).run();
	return result.meta.changes ?? 0;
}

/** Runs statements atomically (one implicit transaction). */
export async function batch(db: Db, statements: D1PreparedStatement[]): Promise<D1Result[]> {
	if (statements.length === 0) return [];
	return db.batch(statements);
}

function toD1Value(value: SqlValue): string | number | null | ArrayBuffer {
	if (typeof value === "boolean") return value ? 1 : 0;
	if (value instanceof Uint8Array) return value.slice().buffer;
	return value;
}

/** ISO 8601 UTC timestamp, the only timestamp format stored in D1. */
export function nowIso(date: Date = new Date()): string {
	return date.toISOString();
}

/** Random, time-ordered id (UUIDv7, RFC 9562). Used for every primary key. */
export function newId(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	const ms = BigInt(Date.now());
	for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
	bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
	bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 9562 variant
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Row types (snake_case, exactly as stored).

export type Visibility = "private" | "people" | "company";
export type TransferStatus = "awaiting_sender" | "awaiting_recipient" | "accepted" | "declined" | "cancelled" | "expired";

export interface UserRow {
	id: string;
	email: string;
	handle: string;
	display_name: string | null;
	created_at: string;
	last_seen_at: string | null;
}

export interface SkillRow {
	id: string;
	owner_id: string;
	name: string;
	namespace_handle: string;
	description: string;
	visibility: Visibility;
	latest_version: number | null;
	created_at: string;
	updated_at: string;
	deleted_at: string | null;
}

export interface SkillVersionRow {
	skill_id: string;
	version: number;
	sha256: string;
	size_bytes: number;
	file_count: number;
	manifest_json: string;
	frontmatter_json: string;
	r2_key: string;
	changelog: string | null;
	published_by: string;
	created_at: string;
}

export interface GrantRow {
	skill_id: string;
	email: string;
	granted_by: string;
	created_at: string;
}

export interface InviteRow {
	email: string;
	first_invited_at: string;
	last_sent_at: string;
	sent_count: number;
}

export interface TransferRow {
	id: string;
	skill_id: string;
	from_user: string;
	to_email: string;
	status: TransferStatus;
	created_at: string;
	updated_at: string;
	expires_at: string;
}

export interface InstallRow {
	user_id: string;
	skill_id: string;
	client: string;
	version: number;
	installed_at: string;
	last_seen_at: string;
}

export interface ConfirmationRow {
	token_hash: string;
	user_id: string;
	action: string;
	payload_json: string;
	created_at: string;
	expires_at: string;
	used_at: string | null;
}

export interface AuditLogRow {
	id: string;
	at: string;
	actor_id: string | null;
	action: string;
	skill_id: string | null;
	target_email: string | null;
	detail_json: string;
}

/**
 * SQL fragment for the visibility predicate (docs/SPEC.md §5) on table alias
 * `s`. Bind the viewer's user id and email, in that order, where it appears:
 *
 *   all<SkillRow>(db, `SELECT s.* FROM skills s WHERE ${VISIBLE_TO_VIEWER}`, user.id, user.email)
 */
export const VISIBLE_TO_VIEWER = `s.deleted_at IS NULL AND (
  s.owner_id = ?
  OR s.visibility = 'company'
  OR (s.visibility = 'people' AND EXISTS (SELECT 1 FROM grants g WHERE g.skill_id = s.id AND g.email = ?))
)`;
