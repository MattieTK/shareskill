import {
	CancelTransferRequestSchema,
	DeleteSkillRequestSchema,
	RespondTransferRequestSchema,
	ShareRequestSchema,
	SkillPathParamsSchema,
	TransferRequestSchema,
	UnshareRequestSchema,
} from "@shareskill/core/api";
import { Hono, type Context } from "hono";
import { getConfirmationStatus } from "../../services/confirmations.ts";
import { deleteSkill } from "../../services/deletion.ts";
import { isConfirmationRequiredResult, shareSkill, unshareSkill } from "../../services/sharing.ts";
import { cancelTransfer, listTransfers, respondToTransfer, transferSkill } from "../../services/transfers.ts";
import type { ApiEnv } from "../app.ts";
import { parseJson, parseOptionalJson, parseWith } from "../validate.ts";

/**
 * Sharing and governance (docs/SPEC.md §9.2). Confirmation-gated endpoints
 * answer `202 {confirmation_required: {confirmation_id, url, message}}` until
 * the user confirms in the browser; poll `GET /confirmations/:id`, then repeat
 * the same request with `confirmation_id`. A confirmation cancelled in the
 * browser yields `200 {cancelled: true, message}`.
 */
export const sharingRoutes = new Hono<ApiEnv>();

function skillIdParam(c: Context<ApiEnv>): string {
	const { ns, name } = parseWith(SkillPathParamsSchema, { ns: c.req.param("ns"), name: c.req.param("name") });
	return `@${ns}/${name}`;
}

function respond(c: Context<ApiEnv>, result: object): Response {
	return c.json(result, isConfirmationRequiredResult(result) ? 202 : 200);
}

sharingRoutes.post("/skills/:ns/:name/share", async (c) => {
	const id = skillIdParam(c);
	const body = await parseJson(c, ShareRequestSchema);
	return respond(c, await shareSkill(c.var.ctx, { id, emails: body.emails, visibility: body.visibility, confirmation_id: body.confirmation_id }));
});

sharingRoutes.post("/skills/:ns/:name/unshare", async (c) => {
	const id = skillIdParam(c);
	const body = await parseJson(c, UnshareRequestSchema);
	return c.json(await unshareSkill(c.var.ctx, { id, emails: body.emails }));
});

sharingRoutes.delete("/skills/:ns/:name", async (c) => {
	const id = skillIdParam(c);
	// The body is optional on DELETE.
	const body = await parseOptionalJson(c, DeleteSkillRequestSchema);
	return respond(c, await deleteSkill(c.var.ctx, { id, confirmation_id: body.confirmation_id }));
});

sharingRoutes.post("/skills/:ns/:name/transfer", async (c) => {
	const id = skillIdParam(c);
	const body = await parseJson(c, TransferRequestSchema);
	return respond(c, await transferSkill(c.var.ctx, { id, to_email: body.to_email, confirmation_id: body.confirmation_id }));
});

sharingRoutes.get("/transfers", async (c) => c.json(await listTransfers(c.var.ctx)));

sharingRoutes.post("/transfers/:id/cancel", async (c) => {
	await parseOptionalJson(c, CancelTransferRequestSchema);
	return c.json(await cancelTransfer(c.var.ctx, { transfer_id: c.req.param("id") }));
});

sharingRoutes.post("/transfers/:id", async (c) => {
	const body = await parseJson(c, RespondTransferRequestSchema);
	return c.json(await respondToTransfer(c.var.ctx, { transfer_id: c.req.param("id"), accept: body.accept }));
});

sharingRoutes.get("/confirmations/:id", async (c) => c.json(await getConfirmationStatus(c.var.ctx, c.req.param("id"))));
