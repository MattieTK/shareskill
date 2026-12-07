import type { MeResponse } from "@shareskill/core/api";
import { isAdminEmail } from "../config.ts";
import type { AppContext } from "../context.ts";
import { first } from "../db.ts";

/** `MeResponse` from @shareskill/core/api (with `company_skills` always set). */
export interface Profile extends MeResponse {
	counts: {
		/** Live skills you own. */
		skills_owned: number;
		/** Live skills shared with you by email (visibility 'people'), not your own. */
		shared_with_me: number;
		/** Live company-wide skills owned by others. */
		company_skills: number;
		/** Your recorded installs (skill × client). */
		installs: number;
	};
}

/** The signed-in user and a few counts. Backs the `whoami` tool and GET /api/v1/me. */
export async function getProfile(ctx: AppContext, _input: Record<string, never> = {}): Promise<Profile> {
	const { user } = ctx;
	const counts = await first<Profile["counts"]>(
		ctx.db,
		`SELECT
  (SELECT COUNT(*) FROM skills WHERE owner_id = ?1 AND deleted_at IS NULL) AS skills_owned,
  (SELECT COUNT(*) FROM skills s WHERE s.deleted_at IS NULL AND s.owner_id != ?1 AND s.visibility = 'people'
     AND EXISTS (SELECT 1 FROM grants g WHERE g.skill_id = s.id AND g.email = ?2)) AS shared_with_me,
  (SELECT COUNT(*) FROM skills WHERE deleted_at IS NULL AND owner_id != ?1 AND visibility = 'company') AS company_skills,
  (SELECT COUNT(*) FROM installs WHERE user_id = ?1) AS installs`,
		user.id,
		user.email,
	);
	return {
		email: user.email,
		handle: user.handle,
		display_name: user.displayName,
		is_admin: isAdminEmail(ctx.env, user.email),
		counts: counts ?? { skills_owned: 0, shared_with_me: 0, company_skills: 0, installs: 0 },
	};
}
