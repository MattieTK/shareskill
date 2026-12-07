import { Hono } from "hono";
import { serviceOrigin } from "../../auth/dev.ts";
import { readSessionUser, requireBrowserUser } from "../../auth/session.ts";
import { skillshareSkillMarkdown } from "../../services/skillshare-skill.ts";
import type { WebEnv } from "../app.ts";
import { GET_STARTED_STYLES, renderGetStarted, renderSignedOut } from "../get-started.ts";
import { navFor, shellResponse } from "../layout.ts";
import { clientGuides, genericSetupPrompt } from "../onboarding/clients.ts";
import { PAGE_SCRIPT } from "../scripts.ts";

/**
 * GET /                            Get started (signed in) or a short intro with Sign in (signed out)
 * GET /skills/skillshare/SKILL.md  the skillshare skill, filled for this origin (session required)
 * (docs/SPEC.md §15)
 */
export const home = new Hono<WebEnv>();

home.get("/", async (c) => {
	const user = await readSessionUser(c.req.raw, c.env).catch(() => null);
	if (!user) {
		return shellResponse({ title: "skillshare", nav: null, body: renderSignedOut(), styles: GET_STARTED_STYLES });
	}
	const origin = serviceOrigin(c.req.raw, c.env);
	return shellResponse({
		title: "Get started",
		nav: navFor(c.env, user, "home"),
		body: renderGetStarted({ user, origin, guides: clientGuides, genericPrompt: genericSetupPrompt }),
		styles: GET_STARTED_STYLES,
		scripts: [PAGE_SCRIPT],
	});
});

home.get("/skills/skillshare/SKILL.md", async (c) => {
	const auth = await requireBrowserUser(c.req.raw, c.env);
	if (!auth.ok) return auth.response;
	return new Response(skillshareSkillMarkdown(auth.ctx.origin), {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"Content-Disposition": 'attachment; filename="SKILL.md"',
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
});
