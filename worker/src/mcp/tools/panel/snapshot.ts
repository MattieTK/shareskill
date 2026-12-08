import type { Transfer } from "@shareskill/core/api";
import type { AppContext } from "../../../context.ts";
import { all, nowIso, VISIBLE_TO_VIEWER, type SkillRow, type Visibility } from "../../../db.ts";
import { CONFIRMATION_TTL_MS } from "../../../services/confirmations.ts";
import { SENDER_DAILY_LIMIT } from "../../../services/invites.ts";
import { getProfile, type Profile } from "../../../services/profile.ts";
import { listPrefsFor, mcpUserCounts } from "../../../services/skill-list.ts";
import { skillIdOf } from "../../../services/skills.ts";
import { listTransfers, TRANSFER_TTL_MS } from "../../../services/transfers.ts";

/**
 * The control panel snapshot (docs/SPEC.md §14.1): everything the View shows,
 * in one read-only call. Built only from the signed-in user's own data and
 * `VISIBLE_TO_VIEWER`, so it never contains a skill the viewer can't see.
 * The View (panel/src/types.ts) mirrors this shape.
 */

/** At most this many `available_skills` (then `truncated: true`). */
export const AVAILABLE_SKILLS_CAP = 200;

export interface PanelGrant {
	email: string;
	/** Whether the address has an account; people without one were invited by email. */
	signed_up: boolean;
}

export interface PanelMySkill {
	id: string;
	name: string;
	description: string;
	visibility: Visibility;
	grants: PanelGrant[];
	latest_version: number | null;
	updated_at: string;
	/** Recorded CLI/tool installs (user × client). */
	installs: number;
	/** Distinct colleagues who read it over the MCP Skills extension. */
	mcp_users: number;
	/** In the owner's own MCP skill list. */
	listed: boolean;
}

export interface PanelAvailableSkill {
	id: string;
	name: string;
	description: string;
	author: { handle: string; display_name: string | null };
	access: "shared_with_you" | "company";
	latest_version: number | null;
	listed: boolean;
	listed_by_default: boolean;
	pinned_version: number | null;
	auto_update: boolean;
}

export interface PanelSnapshot {
	me: Profile;
	my_skills: PanelMySkill[];
	available_skills: PanelAvailableSkill[];
	truncated: boolean;
	transfers: { incoming: Transfer[]; outgoing: Transfer[] };
	limits: {
		available_skills_cap: number;
		invites_per_sender_per_day: number;
		transfer_ttl_days: number;
		confirmation_ttl_minutes: number;
	};
	generated_at: string;
}

type AvailableRow = SkillRow & { owner_handle: string; owner_display_name: string | null };

export async function buildPanelSnapshot(ctx: AppContext): Promise<PanelSnapshot> {
	const { user } = ctx;
	const [me, owned, grantRows, installRows, availableRows, transfers] = await Promise.all([
		getProfile(ctx),
		all<SkillRow>(ctx.db, "SELECT * FROM skills WHERE owner_id = ? AND deleted_at IS NULL ORDER BY name", user.id),
		all<{ skill_id: string; email: string; signed_up: number }>(
			ctx.db,
			`SELECT g.skill_id, g.email, EXISTS (SELECT 1 FROM users u WHERE u.email = g.email) AS signed_up
       FROM grants g JOIN skills s ON s.id = g.skill_id
       WHERE s.owner_id = ? AND s.deleted_at IS NULL ORDER BY g.email`,
			user.id,
		),
		all<{ skill_id: string; n: number }>(
			ctx.db,
			`SELECT i.skill_id, COUNT(*) AS n FROM installs i JOIN skills s ON s.id = i.skill_id
       WHERE s.owner_id = ? AND s.deleted_at IS NULL GROUP BY i.skill_id`,
			user.id,
		),
		// Others' skills the viewer can see. Skills in the viewer's list by
		// default (shared with them by email) and ones they added come first,
		// so the cap never hides a listed skill unless there are >200 of them.
		all<AvailableRow>(
			ctx.db,
			`SELECT s.*, u.handle AS owner_handle, u.display_name AS owner_display_name
       FROM skills s JOIN users u ON u.id = s.owner_id
       LEFT JOIN skill_list_prefs p ON p.user_id = ? AND p.skill_id = s.id
       WHERE ${VISIBLE_TO_VIEWER} AND s.owner_id != ? AND s.latest_version IS NOT NULL
       ORDER BY (s.visibility = 'people') DESC, (p.state = 'added') DESC, s.updated_at DESC, s.namespace_handle, s.name
       LIMIT ?`,
			user.id,
			user.id,
			user.email,
			user.id,
			AVAILABLE_SKILLS_CAP + 1,
		),
		listTransfers(ctx),
	]);

	const truncated = availableRows.length > AVAILABLE_SKILLS_CAP;
	const available = availableRows.slice(0, AVAILABLE_SKILLS_CAP);
	const [prefs, mcpUsers] = await Promise.all([
		listPrefsFor(ctx, [...owned.map((s) => s.id), ...available.map((s) => s.id)]),
		mcpUserCounts(ctx, owned.map((s) => s.id)),
	]);

	const grantsBySkill = new Map<string, PanelGrant[]>();
	for (const row of grantRows) {
		const list = grantsBySkill.get(row.skill_id) ?? [];
		list.push({ email: row.email, signed_up: row.signed_up === 1 });
		grantsBySkill.set(row.skill_id, list);
	}
	const installsBySkill = new Map(installRows.map((row) => [row.skill_id, row.n]));

	return {
		me,
		my_skills: owned.map((skill) => ({
			id: skillIdOf(skill),
			name: skill.name,
			description: skill.description,
			visibility: skill.visibility,
			grants: grantsBySkill.get(skill.id) ?? [],
			latest_version: skill.latest_version,
			updated_at: skill.updated_at,
			installs: installsBySkill.get(skill.id) ?? 0,
			mcp_users: mcpUsers.get(skill.id) ?? 0,
			listed: prefs.get(skill.id)?.listed ?? false,
		})),
		available_skills: available.map((skill) => {
			const pref = prefs.get(skill.id);
			return {
				id: skillIdOf(skill),
				name: skill.name,
				description: skill.description,
				author: { handle: skill.owner_handle, display_name: skill.owner_display_name },
				access: skill.visibility === "company" ? "company" : "shared_with_you",
				latest_version: skill.latest_version,
				listed: pref?.listed ?? false,
				listed_by_default: pref?.listed_by_default ?? false,
				pinned_version: pref?.pinned_version ?? null,
				auto_update: pref?.auto_update ?? false,
			};
		}),
		truncated,
		transfers: {
			incoming: transfers.transfers.filter((t) => t.direction === "incoming"),
			outgoing: transfers.transfers.filter((t) => t.direction === "outgoing"),
		},
		limits: {
			available_skills_cap: AVAILABLE_SKILLS_CAP,
			invites_per_sender_per_day: SENDER_DAILY_LIMIT,
			transfer_ttl_days: Math.round(TRANSFER_TTL_MS / 86_400_000),
			confirmation_ttl_minutes: Math.round(CONFIRMATION_TTL_MS / 60_000),
		},
		generated_at: nowIso(),
	};
}

/** One-paragraph summary for hosts that don't render the UI (and for the model). */
export function snapshotSummary(snapshot: PanelSnapshot): string {
	const mine = snapshot.my_skills.length;
	const listed = snapshot.my_skills.filter((s) => s.listed).length + snapshot.available_skills.filter((s) => s.listed).length;
	const incoming = snapshot.transfers.incoming.filter((t) => t.status === "awaiting_recipient").length;
	const outgoing = snapshot.transfers.outgoing.filter((t) => t.status === "awaiting_recipient" || t.status === "awaiting_sender").length;
	const parts = [
		`shareskill control panel for @${snapshot.me.handle}: ${mine} skill${mine === 1 ? "" : "s"} you own`,
		`${listed} skill${listed === 1 ? "" : "s"} in your MCP skill list (of ${snapshot.available_skills.length}${snapshot.truncated ? "+" : ""} available from colleagues plus your own)`,
		`${incoming} incoming and ${outgoing} outgoing open transfer${incoming + outgoing === 1 ? "" : "s"}.`,
	];
	return `${parts.join(", ")} The panel is shown in clients that support MCP Apps; elsewhere use the tools (share_skill, set_skill_listed, transfer_skill, respond_to_transfer, delete_skill).`;
}
