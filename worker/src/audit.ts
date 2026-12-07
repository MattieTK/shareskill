import type { AppContext } from "./context.ts";
import { newId, nowIso, stmt } from "./db.ts";

/**
 * Audit actions. Use `<noun>.<verb>`; add new ones here so the admin panel can
 * label them. Every state-changing service call must write one. The type is
 * closed (no `string` escape hatch), so `audit()`, `auditStatement()` and
 * `auditIf()` only accept names listed here; raw SQL inserts (the system's
 * `transfer.expired`) use `auditActionSql()` to stay checked too.
 */
export type AuditAction =
	| "user.created"
	| "user.login"
	| "skill.published"
	| "skill.version_published"
	| "skill.shared"
	| "skill.unshared"
	| "skill.visibility_changed"
	| "skill.deleted"
	| "skill.installed"
	| "skill.secret_findings_acknowledged"
	| "skill.secret_suppressed"
	| "transfer.requested"
	| "transfer.confirmed"
	| "transfer.accepted"
	| "transfer.declined"
	| "transfer.cancelled"
	| "invite.sent"
	| "confirmation.created"
	| "confirmation.confirmed"
	| "confirmation.cancelled"
	| "confirmation.used"
	| "confirmation.rejected"
	| "invite.failed"
	| "invite.rate_limited"
	| "transfer.notified"
	| "transfer.notify_failed"
	| "transfer.expired"
	| "skill.bundle_delete_failed"
	/** A user's own MCP skill list preference (docs/SPEC.md §13.2). Never listed on the admin panel. */
	| "skill.list_pref_changed";

/** An audit action name for embedding in SQL as a literal (type-checked against AuditAction). */
export function auditActionSql(action: AuditAction): string {
	return `'${action}'`;
}

export interface AuditOptions {
	skillId?: string;
	targetEmail?: string;
	/** Small JSON-serializable object. Never put skill content or secrets in it. */
	detail?: Record<string, unknown>;
}

/** Statement form, to commit the audit row in the same `batch` as the change it records. */
export function auditStatement(ctx: AppContext, action: AuditAction, options: AuditOptions = {}): D1PreparedStatement {
	return stmt(
		ctx.db,
		"INSERT INTO audit_log (id, at, actor_id, action, skill_id, target_email, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
		newId(),
		nowIso(),
		ctx.user.id,
		action,
		options.skillId ?? null,
		options.targetEmail ?? null,
		JSON.stringify(options.detail ?? {}),
	);
}

/** Records an audit row for an action taken by `ctx.user`. */
export async function audit(ctx: AppContext, action: AuditAction, options: AuditOptions = {}): Promise<void> {
	await auditStatement(ctx, action, options).run();
}
