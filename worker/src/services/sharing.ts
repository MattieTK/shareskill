import type { Cancelled, ConfirmationRequired, ShareResult, SkillSummary, UnshareResponse } from "@shareskill/core/api";
import { auditStatement, type AuditAction } from "../audit.ts";
import { companyDomains, isCompanyEmail, isEmailShaped, normalizeEmail } from "../config.ts";
import type { AppContext } from "../context.ts";
import { all, batch, first, newId, nowIso, stmt, type SkillRow, type SqlValue, type UserRow, type Visibility } from "../db.ts";
import { AppError } from "../errors.ts";
import type { ConfirmOutcome } from "../mcp/elicit.ts";
import { collectExecutedConfirmation, requireConfirmation, type ConfirmationAction } from "./confirmations.ts";
import { sendShareInvite, type InviteStatus } from "./invites.ts";
import { loadOwnedSkill } from "./skill-access.ts";

/**
 * Sharing (docs/SPEC.md §1, §5, §9.1): grants by email, visibility changes
 * (company-wide needs a confirmation), invites for people not signed up yet.
 * Also the small helpers the other governance services share (confirmation
 * gate, owner summaries, company-email checks).
 */

// ---------------------------------------------------------------------------
// Shared governance helpers

/** MCP elicitation hook, passed through to `requireConfirmation`. */
export type Elicit = (message: string) => Promise<ConfirmOutcome>;

/** `ConfirmationRequired` from @shareskill/core/api (REST: HTTP 202). */
export type ConfirmationRequiredResult = ConfirmationRequired;

/** Returned when the user declined (elicitation) or cancelled (confirmation page). Nothing changed. `Cancelled` from @shareskill/core/api. */
export type CancelledResult = Cancelled;

export function isConfirmationRequiredResult(value: unknown): value is ConfirmationRequiredResult {
	return typeof value === "object" && value !== null && "confirmation_required" in value;
}

export function isCancelledResult(value: unknown): value is CancelledResult {
	return typeof value === "object" && value !== null && (value as { cancelled?: unknown }).cancelled === true;
}

/**
 * Runs `requireConfirmation` and returns null when the action may proceed, or
 * the response to send instead (`{confirmation_required}` or `{cancelled}`).
 */
export async function confirmationGate(
	ctx: AppContext,
	request: { action: ConfirmationAction; message: string; payload: Record<string, unknown>; confirmationId?: string; elicit?: Elicit },
): Promise<ConfirmationRequiredResult | CancelledResult | null> {
	const result = await requireConfirmation(ctx, request);
	if (result.status === "confirmed") return null;
	if (result.status === "declined") return { cancelled: true, message: "Cancelled: the confirmation was declined, so nothing was changed." };
	return { confirmation_required: result.confirmation_required };
}

/** `@namespace/name` for a skill row. */
export function skillIdOf(skill: Pick<SkillRow, "namespace_handle" | "name">): string {
	return `@${skill.namespace_handle}/${skill.name}`;
}

/** `SkillSummary` (from @shareskill/core/api) as the owner sees it. */
export type OwnerSkillSummary = SkillSummary & {
	author: { handle: string; email: string; display_name: string | null };
	access: "owner";
	install_count: number;
};

/** `SkillSummary` (from @shareskill/core/api) of a skill, as its owner sees it. */
export async function ownerSkillSummary(ctx: AppContext, skill: SkillRow): Promise<OwnerSkillSummary> {
	const owner = await first<UserRow>(ctx.db, "SELECT * FROM users WHERE id = ?", skill.owner_id);
	const installs = await first<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM installs WHERE skill_id = ?", skill.id);
	return {
		id: skillIdOf(skill),
		namespace: skill.namespace_handle,
		name: skill.name,
		description: skill.description,
		author: { handle: owner?.handle ?? "", email: owner?.email ?? "", display_name: owner?.display_name ?? null },
		visibility: skill.visibility,
		access: "owner",
		latest_version: skill.latest_version,
		updated_at: skill.updated_at,
		install_count: installs?.n ?? 0,
	};
}

/**
 * Normalizes, dedupes and sorts emails, and checks each is in COMPANY_DOMAINS.
 * Throws `invalid_request` naming every bad address.
 */
export function normalizeCompanyEmails(env: Env, emails: readonly string[]): string[] {
	const normalized = [...new Set(emails.map(normalizeEmail))].sort();
	const bad = normalized.filter((email) => !isEmailShaped(email) || !isCompanyEmail(env, email));
	if (bad.length > 0) {
		const domains = companyDomains(env);
		throw new AppError("invalid_request", `Only addresses in the company's domains (${domains.join(", ")}) can be used. Not allowed: ${bad.join(", ")}`, {
			details: { invalid_emails: bad, allowed_domains: domains },
		});
	}
	return normalized;
}

/** A conditional audit insert: commits only when `condition` (SQL) holds at that point of the batch. */
export function auditIf(
	ctx: AppContext,
	action: AuditAction,
	options: { skillId?: string; targetEmail?: string; detail?: Record<string, unknown> },
	condition: string,
	...params: SqlValue[]
): D1PreparedStatement {
	return stmt(
		ctx.db,
		`INSERT INTO audit_log (id, at, actor_id, action, skill_id, target_email, detail_json) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${condition}`,
		newId(),
		nowIso(),
		ctx.user.id,
		action,
		options.skillId ?? null,
		options.targetEmail ?? null,
		JSON.stringify(options.detail ?? {}),
		...params,
	);
}

// ---------------------------------------------------------------------------
// Share / unshare

export interface ShareSkillInput {
	id: string;
	emails?: string[];
	visibility?: Visibility;
	confirmation_id?: string;
	elicit?: Elicit;
}

/** `ShareResult` from @shareskill/core/api, with every optional field the Worker always sets. */
export type ShareSkillResult = ShareResult & {
	skill: OwnerSkillSummary;
	visibility: Visibility;
	/** Emails added in this call. */
	added: string[];
	/** Per requested email: what happened about an invite. */
	invite_status: Record<string, InviteStatus>;
	/** Plain-language statement of who can now see the skill. */
	effect: string;
};

/** `UnshareResponse` from @shareskill/core/api, with every optional field the Worker always sets. */
export type UnshareSkillResult = UnshareResponse & {
	skill: OwnerSkillSummary;
	visibility: Visibility;
	removed: string[];
	effect: string;
};

export function sharingEffect(visibility: Visibility, grants: readonly string[]): string {
	const n = grants.length;
	const people = n === 1 ? "1 person" : `${n} people`;
	switch (visibility) {
		case "private":
			return n === 0
				? "The skill is private: only you can see it."
				: `The skill is private: only you can see it. Its grants (${people}) are kept but do not apply until visibility is set to "people".`;
		case "people":
			return n === 0
				? `Visibility is "people" but there are no grants yet, so only you can see it.`
				: `Visible to you and ${people}: ${grants.join(", ")}.`;
		case "company":
			return `Visible to everyone at the company.${n > 0 ? ` Grants (${people}) are kept but not needed while visibility is "company".` : ""}`;
	}
}

async function grantEmails(ctx: AppContext, skillId: string): Promise<string[]> {
	const rows = await all<{ email: string }>(ctx.db, "SELECT email FROM grants WHERE skill_id = ? ORDER BY email", skillId);
	return rows.map((row) => row.email);
}

/**
 * share_skill / POST /skills/:ns/:name/share. Owner only. Adds grants
 * (idempotent) and/or changes visibility; `company` needs a confirmation
 * (`share.company`). Invites emails that have no account yet.
 */
export async function shareSkill(ctx: AppContext, input: ShareSkillInput): Promise<ShareSkillResult | ConfirmationRequiredResult | CancelledResult> {
	const emails = normalizeCompanyEmails(ctx.env, input.emails ?? []);
	if (input.confirmation_id !== undefined && input.visibility === "company") {
		const collected = await collectExecutedConfirmation<ShareSkillResult>(
			ctx,
			input.confirmation_id,
			"share.company",
			(p) => p.skill === input.id && p.visibility === "company" && JSON.stringify(p.emails ?? []) === JSON.stringify(emails),
		);
		if (collected) return collected;
	}
	const skill = await loadOwnedSkill(ctx, input.id);
	const skillId = skillIdOf(skill);
	// Sharing a private skill with people (and no explicit visibility) makes it
	// visible to them: "share this with bob" must actually give bob access.
	const targetVisibility =
		input.visibility ?? (skill.visibility === "private" && emails.length > 0 ? "people" : skill.visibility);

	if (targetVisibility === "company" && skill.visibility !== "company") {
		const also = emails.length > 0 ? ` It will also be shared with ${emails.join(", ")}.` : "";
		const gate = await confirmationGate(ctx, {
			action: "share.company",
			message: `Make ${skillId} visible to everyone at the company: every signed-in colleague will be able to find and install it.${also}`,
			payload: { skill: skillId, skill_uuid: skill.id, visibility: "company", emails },
			confirmationId: input.confirmation_id,
			elicit: input.elicit,
		});
		if (gate) return gate;
	}

	const before = new Set(await grantEmails(ctx, skill.id));
	const added = emails.filter((email) => !before.has(email));
	const now = nowIso();
	const statements: D1PreparedStatement[] = [];
	for (const email of added) {
		statements.push(
			stmt(
				ctx.db,
				"INSERT INTO grants (skill_id, email, granted_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (skill_id, email) DO NOTHING",
				skill.id,
				email,
				ctx.user.id,
				now,
			),
			auditStatement(ctx, "skill.shared", { skillId: skill.id, targetEmail: email }),
		);
	}
	if (targetVisibility !== skill.visibility) {
		statements.push(
			// Owner re-checked in the write itself, in case of a concurrent transfer.
			stmt(ctx.db, "UPDATE skills SET visibility = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL", targetVisibility, now, skill.id, ctx.user.id),
			auditStatement(ctx, "skill.visibility_changed", { skillId: skill.id, detail: { from: skill.visibility, to: targetVisibility } }),
		);
	}
	await batch(ctx.db, statements);

	const fresh = (await first<SkillRow>(ctx.db, "SELECT * FROM skills WHERE id = ?", skill.id)) ?? skill;
	const grants = await grantEmails(ctx, skill.id);

	// Invites: only for people without an account, and only when the share means something to them.
	const inviteStatus: Record<string, InviteStatus> = {};
	if (emails.length > 0) {
		const placeholders = emails.map(() => "?").join(", ");
		const members = new Set(
			(await all<{ email: string }>(ctx.db, `SELECT email FROM users WHERE email IN (${placeholders})`, ...emails)).map((row) => row.email),
		);
		for (const email of emails) {
			if (members.has(email)) inviteStatus[email] = "already_member";
			else if (fresh.visibility === "private") inviteStatus[email] = "skipped_private";
			else inviteStatus[email] = await sendShareInvite(ctx, { email, skillId, skillUuid: skill.id });
		}
	}

	return {
		skill: await ownerSkillSummary(ctx, fresh),
		visibility: fresh.visibility,
		grants,
		added,
		invited: Object.entries(inviteStatus)
			.filter(([, status]) => status === "sent")
			.map(([email]) => email),
		invite_status: inviteStatus,
		effect: sharingEffect(fresh.visibility, grants),
	};
}

/** unshare_skill / POST /skills/:ns/:name/unshare. Owner only. Removes grants. */
export async function unshareSkill(ctx: AppContext, input: { id: string; emails: string[] }): Promise<UnshareSkillResult> {
	const skill = await loadOwnedSkill(ctx, input.id);
	const emails = [...new Set(input.emails.map(normalizeEmail))].sort();
	if (emails.length === 0) throw new AppError("invalid_request", "Give at least one email to unshare.");
	const before = new Set(await grantEmails(ctx, skill.id));
	const removed = emails.filter((email) => before.has(email));
	const statements: D1PreparedStatement[] = [];
	for (const email of removed) {
		statements.push(
			stmt(ctx.db, "DELETE FROM grants WHERE skill_id = ? AND email = ?", skill.id, email),
			auditStatement(ctx, "skill.unshared", { skillId: skill.id, targetEmail: email }),
		);
	}
	await batch(ctx.db, statements);
	const grants = await grantEmails(ctx, skill.id);
	return {
		skill: await ownerSkillSummary(ctx, skill),
		visibility: skill.visibility,
		grants,
		removed,
		effect: sharingEffect(skill.visibility, grants),
	};
}
