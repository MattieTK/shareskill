import { z } from "zod";
import { finalizeUpload } from "../../../services/publish.ts";
import { defineTool } from "../../tool.ts";
import { elicitFor, publishOptionsShape, publishResult } from "./publish-skill.ts";

export const finalizeUploadTool = defineTool({
	name: "finalize_upload",
	description: "Publish the bundle uploaded with publish_skill(begin_upload). Validates and scans for secrets; findings block publishing.",
	inputSchema: {
		upload_id: z.string(),
		...publishOptionsShape,
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	async handler({ upload_id, ...options }, ctx) {
		return publishResult(await finalizeUpload(ctx, { ...options, upload_id, elicit: elicitFor(ctx) }), "finalize_upload");
	},
});
