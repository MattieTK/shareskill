import { validateFiles } from "@shareskill/core";
import {
  CreateUploadResponseSchema,
  type Finding,
  FinalizeUploadResponseSchema,
  isPublishFindings,
  type PublishSuccess,
  ValidationFailedDetailsSchema,
  VisibilitySchema,
} from "@shareskill/core/api";
import { basename, resolve } from "node:path";
import { withConfirmation } from "../confirm.ts";
import { CliError, EXIT, usageError } from "../errors.ts";
import { findingsError, formatFinding, printReport, readSkillDir } from "../publish.ts";
import { api, bool, type Cmd, confirmationOptions, list, str } from "./common.ts";

export async function publish(c: Cmd): Promise<void> {
  const dirArg = c.positionals[0];
  if (!dirArg) throw usageError("Missing the skill directory.", "Usage: shareskill publish <dir> [--changelog …] [--visibility private|people|company]");
  const dir = resolve(c.ctx.cwd, dirArg);
  const visibilityArg = str(c.values, "visibility");
  const visibility = visibilityArg === undefined ? undefined : VisibilitySchema.safeParse(visibilityArg);
  if (visibility && !visibility.success) throw usageError("--visibility must be private, people or company.");
  const acks = list(c.values, "ack").flatMap((a) => a.split(",")).map((a) => a.trim()).filter(Boolean);
  const changelog = str(c.values, "changelog");

  // 1. Local validation with the same code the server runs.
  const { files } = await readSkillDir(dir);
  const name = basename(dir);
  const v = await validateFiles(files, { expectedName: name });
  c.out.progress(`Checked ${dir}: ${v.fileCount} files, ${v.bundle.length} bytes compressed.`);
  printReport(c.out, v);
  if (v.suppressed.length) c.out.progress(`${v.suppressed.length} finding(s) suppressed with shareskill:allow-secret (recorded in the audit log on publish).`);
  if (v.errors.length > 0) {
    throw new CliError("validation_failed", `${dir} is not a valid skill (${v.errors.length} error${v.errors.length === 1 ? "" : "s"}).`, {
      exitCode: EXIT.BLOCKED,
      details: { errors: v.errors, warnings: v.warnings },
      hint: "Fix the errors above and run publish again. Spec: https://agentskills.io/specification",
    });
  }
  const unacked = v.findings.filter((f) => !acks.includes(f.id));
  if (v.findings.length > 0) printFindings(c, v.findings, acks);
  if (unacked.length > 0) throw findingsError(unacked, dirArg, acks, "local");
  if (bool(c.values, "dry-run")) {
    c.out.line(`Dry run: ${v.skill?.name ?? name} is valid and ready to publish.`);
    c.out.data({ ok: true, dry_run: true, name: v.skill?.name, sha256: v.sha256, file_count: v.fileCount, size_bytes: v.bundle.length, warnings: v.warnings, findings: v.findings });
    return;
  }

  // 2. Upload: create slot, PUT to the signed URL, finalize (with confirmation if needed).
  const client = await api(c);
  const upload = async () => {
    const slot = await client.request("POST", "/uploads", { body: { size_bytes: v.bundle.length, sha256: v.sha256 }, schema: CreateUploadResponseSchema });
    await client.signed("PUT", slot.url, v.bundle);
    return slot.upload_id;
  };
  let uploadId = await upload();
  const finalize = async (confirmationId: string | undefined) => {
    const body = {
      ...(acks.length ? { acknowledge_findings: acks } : {}),
      ...(confirmationId ? { confirmation_id: confirmationId } : {}),
      ...(changelog ? { changelog } : {}),
      ...(visibility?.success ? { visibility: visibility.data } : {}),
    };
    const path = () => `/uploads/${encodeURIComponent(uploadId)}/finalize`;
    try {
      return await client.request("POST", path(), { body, schema: FinalizeUploadResponseSchema });
    } catch (error) {
      // The upload slot may have expired while waiting for a confirmation: upload again once.
      if (confirmationId && error instanceof CliError && /not_found|expired|gone/.test(error.code)) {
        uploadId = await upload();
        return await client.request("POST", path(), { body, schema: FinalizeUploadResponseSchema });
      }
      if (error instanceof CliError && error.code === "validation_failed") {
        const details = ValidationFailedDetailsSchema.safeParse(error.details);
        if (details.success) printReport(c.out, details.data);
      }
      throw error;
    }
  };
  const result = await withConfirmation(client, c.out, confirmationOptions(c), finalize);
  if (isPublishFindings(result)) {
    printFindings(c, result.findings, acks);
    throw findingsError(result.findings, dirArg, acks, "server");
  }
  const ok = result as PublishSuccess;
  if (ok.warnings?.length) printReport(c.out, { warnings: ok.warnings });
  c.out.line(`Published ${ok.skill.id} v${ok.version.version} (visibility: ${ok.skill.visibility}).`);
  if (ok.message) c.out.line(ok.message);
  if (ok.skill.visibility === "private") c.out.line(`Share it: shareskill share ${ok.skill.id} --email someone@company.com  (or --visibility company)`);
  c.out.data(ok);
}

function printFindings(c: Cmd, findings: Finding[], acks: string[]): void {
  c.out.progress(`Possible secrets (${findings.length}):`);
  for (const f of findings) c.out.progress(`  ${acks.includes(f.id) ? "(acknowledged) " : ""}${formatFinding(f)}`);
}
