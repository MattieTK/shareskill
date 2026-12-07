import { FinalizeUploadRequestSchema, InlineFileSchema, isConfirmationRequired } from "@skillshare/core/api";
import { z } from "zod";
import { AppError } from "../../../errors.ts";
import { beginUpload, MAX_INLINE_BYTES, publishInline, type PublishResult } from "../../../services/publish.ts";
import { defineTool, jsonResult, type ToolContext } from "../../tool.ts";
import { sq } from "./install-skill.ts";

/** Options shared by publish_skill and finalize_upload: the REST finalize body (`FinalizeUploadRequestSchema`), with model-facing descriptions. */
const finalizeFields = FinalizeUploadRequestSchema.shape;
export const publishOptionsShape = {
	id: finalizeFields.id.describe("Existing skill (@handle/name) to publish to; only needed if you own several with this name"),
	changelog: finalizeFields.changelog,
	visibility: finalizeFields.visibility.describe("For new skills only; default private. company is not applied here: use share_skill"),
	acknowledge_findings: finalizeFields.acknowledge_findings.describe("Every secret-finding id, only if the user agrees they are not secrets"),
	confirmation_id: finalizeFields.confirmation_id.describe("From a previous confirmation_required response, after the user confirmed"),
};

export function elicitFor(ctx: ToolContext) {
	return ctx.canElicit ? (message: string) => ctx.confirm(message) : undefined;
}

export function publishResult(result: PublishResult, retry: string) {
	if (isConfirmationRequired(result)) {
		return jsonResult({
			...result,
			next_step: `Ask the user to open ${result.confirmation_required.url} and confirm, then call ${retry} with the same arguments plus confirmation_id "${result.confirmation_required.confirmation_id}".`,
		});
	}
	return jsonResult(result);
}

export function uploadSteps(url: string): { description: string; command: string }[] {
	return [
		{
			description: "Pack the skill directory (SKILL.md at its root)",
			command: `ARCHIVE="$(mktemp -d)/skill.tar.gz" && COPYFILE_DISABLE=1 tar -czf "$ARCHIVE" -C <skill-dir> .`,
		},
		{ description: "Upload (single use, expires in 5 minutes)", command: `curl -fsS -X PUT -H 'Content-Type: application/gzip' --data-binary @"$ARCHIVE" ${sq(url)}` },
	];
}

export const publishSkillTool = defineTool({
	name: "publish_skill",
	description: `Publish a skill or a new version of yours. Pass files inline (≤${MAX_INLINE_BYTES / 1024} KiB total), or begin_upload: true to get an upload URL for a .tar.gz, then call finalize_upload. Validates and scans for secrets; findings block publishing.`,
	inputSchema: {
		files: z
			.array(InlineFileSchema)
			.max(500)
			.optional()
			.describe("[{path, content | content_base64, executable?}], SKILL.md at the root"),
		begin_upload: z.boolean().optional(),
		...publishOptionsShape,
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	async handler({ files, begin_upload, ...options }, ctx) {
		if (begin_upload) {
			if (files) throw new AppError("invalid_request", "Pass either files or begin_upload, not both");
			const upload = await beginUpload(ctx);
			return jsonResult({
				...upload,
				steps: uploadSteps(upload.url),
				next_step: `After the upload succeeds, call finalize_upload with upload_id "${upload.upload_id}".`,
			});
		}
		if (!files) throw new AppError("invalid_request", "Pass files (inline) or begin_upload: true");
		return publishResult(await publishInline(ctx, { ...options, files, elicit: elicitFor(ctx) }), "publish_skill");
	},
});
