import { Hono } from "hono";
import { loadUser } from "../../auth/users.ts";
import { createAppContext } from "../../context.ts";
import { first, type SkillRow, type SkillVersionRow } from "../../db.ts";
import { AppError } from "../../errors.ts";
import { verifyBundleToken } from "../../services/bundles.ts";
import { receiveUpload } from "../../services/publish.ts";
import { loadVisibleSkill } from "../../services/skill-access.ts";
import { skillIdOf } from "../../services/skills.ts";
import type { WebEnv } from "../app.ts";

/**
 * Signed bundle URLs (docs/SPEC.md §6). Not bearer-authenticated: the HMAC
 * token in the path is the credential (see src/services/bundles.ts).
 *
 *   GET /b/dl/<token>  streams a stored bundle. Re-checks, as the token's user,
 *                      that the skill is still visible and that the version and
 *                      sha256 still match before streaming.
 *   PUT /b/ul/<token>  stores the request body (a .tar.gz) in an upload slot.
 *                      Single-use.
 */
export const bundlesPages = new Hono<WebEnv>();

const NOT_AVAILABLE = () => new AppError("not_found", "This bundle is not available");

bundlesPages.get("/b/dl/:token", async (c) => {
	const claims = await verifyBundleToken(c.env, c.req.param("token"), "dl");
	const user = await loadUser(c.env, claims.u);
	if (!user) throw NOT_AVAILABLE();
	const ctx = createAppContext(c.env, user);

	// Resolve the row id to its @ns/name and go through the shared visibility check as the token's user.
	const ref = await first<Pick<SkillRow, "id" | "namespace_handle" | "name">>(c.env.DB, "SELECT id, namespace_handle, name FROM skills WHERE id = ?", claims.s);
	if (!ref) throw NOT_AVAILABLE();
	let skill: SkillRow;
	try {
		skill = await loadVisibleSkill(ctx, skillIdOf(ref));
	} catch (error) {
		if (error instanceof AppError && error.code === "not_found") throw NOT_AVAILABLE();
		throw error;
	}
	if (skill.id !== claims.s) throw NOT_AVAILABLE();

	const version = await first<SkillVersionRow>(c.env.DB, "SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?", skill.id, claims.v);
	if (!version || version.sha256 !== claims.h) throw NOT_AVAILABLE();
	const object = await c.env.BUNDLES.get(version.r2_key);
	if (!object) throw NOT_AVAILABLE();

	return new Response(object.body, {
		headers: {
			"Content-Type": "application/gzip",
			"Content-Length": String(object.size),
			"Content-Disposition": `attachment; filename="${skill.name}-${version.version}.tar.gz"`,
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
			"X-Skillshare-Sha256": version.sha256,
		},
	});
});

bundlesPages.put("/b/ul/:token", async (c) => {
	const result = await receiveUpload(c.env, c.req.param("token"), c.req.raw);
	return c.json(result, 201, { "Cache-Control": "no-store" });
});
