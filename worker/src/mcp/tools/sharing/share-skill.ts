import { ShareRequestSchema } from "@skillshare/core/api";
import { z } from "zod";
import { shareSkill } from "../../../services/sharing.ts";
import { defineTool } from "../../tool.ts";
import { elicitFor, governanceResult } from "./result.ts";

export const shareSkillTool = defineTool({
	name: "share_skill",
	description:
		"Share a skill you own: add company emails (people not signed up yet get an invite) and/or set visibility: private (only you), " +
		"people (you + shared emails), company (everyone; needs the user's confirmation). With only id, shows current sharing.",
	inputSchema: {
		id: z.string().describe("Skill id, @handle/skill-name"),
		emails: ShareRequestSchema.shape.emails.describe("Emails to share with"),
		visibility: ShareRequestSchema.shape.visibility,
		confirmation_id: ShareRequestSchema.shape.confirmation_id.describe("From a previous confirmation_required response, after the user confirmed"),
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
	async handler({ id, emails, visibility, confirmation_id }, ctx) {
		return governanceResult("share_skill", await shareSkill(ctx, { id, emails, visibility, confirmation_id, elicit: elicitFor(ctx) }));
	},
});
