import { getProfile } from "../../services/profile.ts";
import { defineTool, jsonResult } from "../tool.ts";

export const whoami = defineTool({
	name: "whoami",
	description: "Who you are on shareskill: email, handle (your @namespace) and counts of your skills, skills shared with you and installs.",
	inputSchema: {},
	annotations: { readOnlyHint: true, openWorldHint: false },
	async handler(_args, ctx) {
		const profile = await getProfile(ctx);
		return jsonResult({ ...profile, client: { elicitation: ctx.canElicit } });
	},
});
