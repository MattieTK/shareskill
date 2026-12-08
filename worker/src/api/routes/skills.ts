import {
	CheckUpdatesRequestSchema,
	CreateUploadRequestSchema,
	DownloadRequestSchema,
	FinalizeUploadRequestSchema,
	GetSkillQuerySchema,
	RecordInstallRequestSchema,
	SearchSkillsQuerySchema,
	SetSkillListedRequestSchema,
	SkillPathParamsSchema,
	isConfirmationRequired,
} from "@shareskill/core/api";
import type { Context } from "hono";
import { Hono } from "hono";
import { recordInstall, listSkillStats, skillStats } from "../../services/installs.ts";
import { beginUpload, finalizeUpload } from "../../services/publish.ts";
import { setSkillListed } from "../../services/skill-list.ts";
import { createDownload, getSkill, searchSkills } from "../../services/skills.ts";
import { checkUpdates } from "../../services/updates.ts";
import type { ApiEnv } from "../app.ts";
import { parseJson, parseOptionalJson, parseQuery, parseWith } from "../validate.ts";

/**
 * Skill lifecycle REST routes for the CLI (docs/SPEC.md §9.2). Thin wrappers
 * over src/services/{skills,publish,installs,updates}.ts; the MCP tools in
 * src/mcp/tools/skills/ call the same services and return the same shapes.
 */
export const skillsRoutes = new Hono<ApiEnv>();

/** `:ns/:name` → `@ns/name` (validated). */
function skillIdParam(c: Context<ApiEnv>): string {
	const { ns, name } = parseWith(SkillPathParamsSchema, { ns: c.req.param("ns"), name: c.req.param("name") });
	return `@${ns}/${name}`;
}

skillsRoutes.get("/skills", async (c) => {
	const query = parseQuery(c, SearchSkillsQuerySchema);
	return c.json(await searchSkills(c.var.ctx, query));
});

skillsRoutes.get("/skills/:ns/:name", async (c) => {
	const id = skillIdParam(c);
	const { version } = parseQuery(c, GetSkillQuerySchema);
	return c.json(await getSkill(c.var.ctx, { id, ...(version !== undefined ? { version } : {}) }));
});

skillsRoutes.post("/skills/:ns/:name/download", async (c) => {
	const id = skillIdParam(c);
	const body = await parseOptionalJson(c, DownloadRequestSchema);
	return c.json(await createDownload(c.var.ctx, { id, ...(body.version !== undefined ? { version: body.version } : {}) }));
});

skillsRoutes.get("/skills/:ns/:name/stats", async (c) => c.json(await skillStats(c.var.ctx, { id: skillIdParam(c) })));

/** Whether the skill is in the caller's MCP skill list (docs/SPEC.md §13.2). */
skillsRoutes.put("/skills/:ns/:name/listed", async (c) => {
	const id = skillIdParam(c);
	const { listed, version, auto_update } = await parseJson(c, SetSkillListedRequestSchema);
	return c.json(await setSkillListed(c.var.ctx, { id, listed, version, auto_update }));
});

/** Stats for every skill the caller owns (`shareskill stats` with no id). */
skillsRoutes.get("/stats", async (c) => c.json(await listSkillStats(c.var.ctx)));

skillsRoutes.post("/uploads", async (c) => {
	const body = await parseOptionalJson(c, CreateUploadRequestSchema);
	return c.json(await beginUpload(c.var.ctx, body), 201);
});

skillsRoutes.post("/uploads/:id/finalize", async (c) => {
	const body = await parseOptionalJson(c, FinalizeUploadRequestSchema);
	const result = await finalizeUpload(c.var.ctx, { ...body, upload_id: c.req.param("id") });
	if ("skill" in result) return c.json(result, 201);
	if (isConfirmationRequired(result)) return c.json(result, 202);
	return c.json(result, 200); // {findings}: blocked by the secret scan
});

skillsRoutes.post("/updates", async (c) => {
	const body = await parseJson(c, CheckUpdatesRequestSchema);
	return c.json(await checkUpdates(c.var.ctx, body));
});

skillsRoutes.post("/installs", async (c) => {
	const body = await parseJson(c, RecordInstallRequestSchema);
	return c.json(await recordInstall(c.var.ctx, body));
});
