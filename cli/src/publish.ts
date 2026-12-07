import type { BundleInputFile, ValidationIssue } from "@shareskill/core";
import type { Finding } from "@shareskill/core/api";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { CliError, EXIT } from "./errors.ts";
import { MARKER_FILE } from "./install.ts";
import type { Output } from "./output.ts";

/** Entries never published (at any depth). */
export const PUBLISH_SKIP = new Set([".git", "node_modules", ".DS_Store", MARKER_FILE]);

/** Reads a skill directory into bundle input files. Symlinks are rejected (bundles cannot contain them). */
export async function readSkillDir(dir: string): Promise<{ files: BundleInputFile[]; skipped: string[] }> {
  const files: BundleInputFile[] = [];
  const skipped: string[] = [];
  const root = dir;
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (PUBLISH_SKIP.has(entry.name)) {
        skipped.push(rel);
        continue;
      }
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new CliError("symlink_in_skill", `${rel} is a symlink; skill bundles cannot contain symlinks.`, {
          exitCode: EXIT.BLOCKED,
          hint: "Replace it with a real file or remove it.",
        });
      }
      if (st.isDirectory()) await walk(full);
      else if (st.isFile()) files.push({ path: rel, data: new Uint8Array(await readFile(full)), executable: (st.mode & 0o111) !== 0 });
      else skipped.push(rel);
    }
  }
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new CliError("not_a_directory", `${dir} is not a directory.`, { exitCode: EXIT.USAGE, hint: "Pass the skill folder (the one containing SKILL.md)." });
  }
  await walk(dir);
  return { files, skipped };
}

export function formatIssue(issue: ValidationIssue): string {
  return `${issue.path ? `${issue.path}: ` : ""}${issue.message} [${issue.code}]`;
}

/** One line per finding. `preview` is already redacted by core/the server; never print anything else of the secret. */
export function formatFinding(f: Pick<Finding, "id" | "rule" | "path" | "line" | "preview" | "severity"> & { description?: string }): string {
  return `[${f.severity}] ${f.path}:${f.line}  ${f.rule}${f.description ? ` (${f.description})` : ""}  preview: ${f.preview}  id: ${f.id}`;
}

export function printReport(out: Output, report: { errors?: ValidationIssue[]; warnings?: ValidationIssue[] }): void {
  if (report.errors?.length) {
    out.progress(`Errors (${report.errors.length}):`);
    for (const e of report.errors) out.progress(`  ✗ ${formatIssue(e)}`);
  }
  if (report.warnings?.length) {
    out.progress(`Warnings (${report.warnings.length}):`);
    for (const w of report.warnings) out.progress(`  ! ${formatIssue(w)}`);
  }
}

export function findingsError(findings: Finding[] | { id: string }[], dir: string, acked: string[], source: "local" | "server"): CliError {
  const ids = findings.map((f) => f.id);
  const ackArgs = [...new Set([...acked, ...ids])].map((id) => `--ack ${id}`).join(" ");
  return new CliError(
    "secret_findings",
    `${source === "local" ? "Possible secrets found" : "The server found possible secrets"} in ${findings.length === 1 ? "1 place" : `${findings.length} places`}; publish blocked.`,
    {
      exitCode: EXIT.BLOCKED,
      details: { findings },
      hint:
        `Remove the secrets (best), or add the comment \`shareskill:allow-secret\` on a line that is a false positive, ` +
        `or publish anyway by acknowledging each finding: \`shareskill publish ${dir} ${ackArgs}\` ` +
        `(this needs a browser confirmation).`,
    },
  );
}
