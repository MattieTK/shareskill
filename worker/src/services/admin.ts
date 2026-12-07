import { auditActionSql } from "../audit.ts";
import { isAdminEmail } from "../config.ts";
import type { AppContext } from "../context.ts";
import { batch, nowIso, stmt } from "../db.ts";
import { errors } from "../errors.ts";

/**
 * Aggregate statistics for the admin panel (docs/SPEC.md §1, §9.3).
 *
 * Privacy rules (enforced here, in SQL and in `redactActivity`, so every
 * consumer of `getAdminStats` gets the same redaction):
 * - Skill names and descriptions appear only for live `company` skills.
 *   Private, people-shared and deleted skills are only ever counted.
 * - Audit rows never expose `detail_json` (it is not even selected). The skill
 *   is named only while it is currently live and `company`-visible; otherwise
 *   it is "(private skill)". `target_email` is shown only when it is the
 *   actor's own email. Unknown-looking action strings are replaced.
 *   Preference actions (`skill.list_pref_changed`) are not listed at all.
 *
 * Performance (10k skills, 100k audit rows): every query is either served by
 * an index from 0001_initial.sql or is a single aggregate over one table:
 * - skills by visibility, top publishers' skill counts: partial indexes
 *   skills_company_idx / skills_owner_idx (covering, WHERE deleted_at IS NULL)
 * - top installers: installs primary key (user_id, …), GROUP BY in index order
 * - top skills: installs_skill_idx, joined to skills by primary key
 * - company installs: skills_company_idx → installs_skill_idx
 * - recent activity: audit_log_at_idx (reverse scan, LIMIT 100), PK joins
 * - users / active users, versions per publisher, installs by client, pending
 *   transfers: single-table aggregates (see the admin report for optional
 *   indexes that would make them covering).
 * All statements go to D1 in one batch (one round trip).
 */

export const TOP_N = 10;
export const ACTIVITY_LIMIT = 100;
export const ACTIVE_WINDOW_DAYS = 30;
export const PRIVATE_SKILL_LABEL = "(private skill)";
export const REDACTED = "(redacted)";

export interface AdminStats {
	generated_at: string;
	totals: {
		users: number;
		/** Users with last_seen_at in the last 30 days. */
		active_users_30d: number;
		/** Live (not deleted) skills. */
		skills: { total: number; private: number; people: number; company: number };
		/** All published versions (including those of since-deleted skills). */
		versions: number;
		/** Share grant rows (skill × email). */
		grants: number;
		installs: {
			total: number;
			by_client: { client: string; installs: number }[];
			/** Installs of skills that are not live company skills, as one number. */
			non_company: number;
		};
		/** Transfers awaiting the sender or recipient that have not expired. */
		pending_transfers: number;
	};
	top_publishers: { email: string; handle: string; skills: number; versions: number }[];
	top_installers: { email: string; handle: string; installs: number; skills: number }[];
	/** Live company-visible skills only. */
	top_skills: { id: string; owner_email: string; owner_handle: string; installs: number }[];
	recent_activity: ActivityEntry[];
}

export interface ActivityEntry {
	at: string;
	/** Actor's email, or null for system actions / deleted users. */
	actor_email: string | null;
	action: string;
	/** `@ns/name` for live company skills, "(private skill)" otherwise, null if none. */
	skill: string | null;
	/** Only when it is the actor's own email; "(redacted)" when present but someone else's. */
	target_email: string | null;
}

/** Raw audit row as selected (never includes detail_json). */
export interface ActivityRow {
	at: string;
	action: string;
	skill_id: string | null;
	target_email: string | null;
	actor_email: string | null;
	skill_ns: string | null;
	skill_name: string | null;
	skill_visibility: string | null;
	skill_deleted_at: string | null;
}

/**
 * Personal preferences (which skills someone keeps in their MCP skill list) are
 * audited but never shown as activity: they say what a colleague uses.
 */
const PREFERENCE_ACTIONS = [auditActionSql("skill.list_pref_changed")].join(", ");

const ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** Applies the audit redaction rules to one row. Exported for tests. */
export function redactActivity(row: ActivityRow): ActivityEntry {
	let skill: string | null = null;
	if (row.skill_id !== null) {
		const isPublic = row.skill_visibility === "company" && row.skill_deleted_at === null && row.skill_ns !== null && row.skill_name !== null;
		skill = isPublic ? `@${row.skill_ns}/${row.skill_name}` : PRIVATE_SKILL_LABEL;
	}
	let target: string | null = null;
	if (row.target_email !== null) {
		target = row.actor_email !== null && row.target_email === row.actor_email ? row.target_email : REDACTED;
	}
	return {
		at: row.at,
		actor_email: row.actor_email,
		action: ACTION_PATTERN.test(row.action) && row.action.length <= 64 ? row.action : "(other)",
		skill,
		target_email: target,
	};
}

/** Admin-only aggregate statistics. Throws `forbidden` for anyone not in ADMIN_EMAILS. */
export async function getAdminStats(ctx: AppContext, _input: Record<string, never> = {}): Promise<AdminStats> {
	if (!isAdminEmail(ctx.env, ctx.user.email)) throw errors.forbidden("Admins only.");

	const now = new Date();
	const nowStr = nowIso(now);
	const activeSince = nowIso(new Date(now.getTime() - ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000));
	const db = ctx.db;

	const results = await batch(db, [
		// 0: users
		stmt(db, "SELECT COUNT(*) AS users, COALESCE(SUM(last_seen_at >= ?), 0) AS active FROM users", activeSince),
		// 1: live skills by visibility (covering partial index skills_company_idx)
		stmt(db, "SELECT visibility, COUNT(*) AS n FROM skills WHERE deleted_at IS NULL GROUP BY visibility"),
		// 2: versions, grants, pending transfers
		stmt(
			db,
			`SELECT
  (SELECT COUNT(*) FROM skill_versions) AS versions,
  (SELECT COUNT(*) FROM grants) AS grants,
  (SELECT COUNT(*) FROM transfers WHERE status IN ('awaiting_sender', 'awaiting_recipient') AND expires_at > ?) AS pending_transfers,
  (SELECT COUNT(*) FROM installs) AS installs,
  (SELECT COUNT(*) FROM skills s JOIN installs i ON i.skill_id = s.id
     WHERE s.deleted_at IS NULL AND s.visibility = 'company') AS company_installs`,
			nowStr,
		),
		// 3: installs by client
		stmt(db, `SELECT client, COUNT(*) AS installs FROM installs GROUP BY client ORDER BY installs DESC, client LIMIT ${TOP_N * 2}`),
		// 4: top publishers by live skills, then versions published
		stmt(
			db,
			`WITH sk AS (SELECT owner_id AS user_id, COUNT(*) AS skills FROM skills WHERE deleted_at IS NULL GROUP BY owner_id),
     vs AS (SELECT published_by AS user_id, COUNT(*) AS versions FROM skill_versions GROUP BY published_by),
     ids AS (SELECT user_id FROM sk UNION SELECT user_id FROM vs)
SELECT u.email, u.handle, COALESCE(sk.skills, 0) AS skills, COALESCE(vs.versions, 0) AS versions
FROM ids JOIN users u ON u.id = ids.user_id
LEFT JOIN sk ON sk.user_id = ids.user_id
LEFT JOIN vs ON vs.user_id = ids.user_id
ORDER BY skills DESC, versions DESC, u.handle
LIMIT ${TOP_N}`,
		),
		// 5: top installers (installs PK is (user_id, skill_id, client))
		stmt(
			db,
			`SELECT u.email, u.handle, i.installs, i.skills
FROM (SELECT user_id, COUNT(*) AS installs, COUNT(DISTINCT skill_id) AS skills FROM installs GROUP BY user_id) i
JOIN users u ON u.id = i.user_id
ORDER BY i.installs DESC, u.handle
LIMIT ${TOP_N}`,
		),
		// 6: top live company skills by installs (installs_skill_idx, skills PK)
		stmt(
			db,
			`SELECT s.namespace_handle AS ns, s.name, u.email AS owner_email, u.handle AS owner_handle, i.installs
FROM (SELECT skill_id, COUNT(*) AS installs FROM installs GROUP BY skill_id) i
JOIN skills s ON s.id = i.skill_id
JOIN users u ON u.id = s.owner_id
WHERE s.deleted_at IS NULL AND s.visibility = 'company'
ORDER BY i.installs DESC, s.namespace_handle, s.name
LIMIT ${TOP_N}`,
		),
		// 7: recent activity (audit_log_at_idx). detail_json is deliberately not selected.
		stmt(
			db,
			`SELECT a.at, a.action, a.skill_id, a.target_email, u.email AS actor_email,
       s.namespace_handle AS skill_ns, s.name AS skill_name, s.visibility AS skill_visibility, s.deleted_at AS skill_deleted_at
FROM audit_log a
LEFT JOIN users u ON u.id = a.actor_id
LEFT JOIN skills s ON s.id = a.skill_id
WHERE a.action NOT IN (${PREFERENCE_ACTIONS})
ORDER BY a.at DESC, a.id DESC
LIMIT ${ACTIVITY_LIMIT}`,
		),
	]);

	const rows = <T>(index: number): T[] => (results[index]?.results ?? []) as T[];

	const userRow = rows<{ users: number; active: number }>(0)[0] ?? { users: 0, active: 0 };
	const skills = { total: 0, private: 0, people: 0, company: 0 };
	for (const row of rows<{ visibility: string; n: number }>(1)) {
		if (row.visibility === "private" || row.visibility === "people" || row.visibility === "company") {
			skills[row.visibility] = row.n;
		}
		skills.total += row.n;
	}
	const misc = rows<{ versions: number; grants: number; pending_transfers: number; installs: number; company_installs: number }>(2)[0] ?? {
		versions: 0,
		grants: 0,
		pending_transfers: 0,
		installs: 0,
		company_installs: 0,
	};

	return {
		generated_at: nowStr,
		totals: {
			users: userRow.users,
			active_users_30d: userRow.active,
			skills,
			versions: misc.versions,
			grants: misc.grants,
			installs: {
				total: misc.installs,
				by_client: rows<{ client: string; installs: number }>(3),
				non_company: misc.installs - misc.company_installs,
			},
			pending_transfers: misc.pending_transfers,
		},
		top_publishers: rows<AdminStats["top_publishers"][number]>(4),
		top_installers: rows<AdminStats["top_installers"][number]>(5),
		top_skills: rows<{ ns: string; name: string; owner_email: string; owner_handle: string; installs: number }>(6).map((row) => ({
			id: `@${row.ns}/${row.name}`,
			owner_email: row.owner_email,
			owner_handle: row.owner_handle,
			installs: row.installs,
		})),
		recent_activity: rows<ActivityRow>(7).map(redactActivity),
	};
}
