/**
 * Skill package validation: unpack → SKILL.md + frontmatter checks → secret
 * scan → manifest. Shared by the CLI (fast feedback) and the Worker
 * (authoritative), SPEC §6.
 */
import {
  BundleError,
  buildManifest,
  packBundle,
  sha256Hex,
  unpackBundle,
  type BundleFile,
  type BundleInputFile,
  type BundleLimits,
  type ManifestEntry,
} from "./bundle/index.ts";
import { allowedToolsString, validateSkillMd, type Frontmatter } from "./frontmatter/index.ts";
import { scanFiles, type ExtraSecretPattern, type Finding } from "./secrets/index.ts";
import type { ValidationIssue } from "./types.ts";
import { utf8Decode } from "./util/bytes.ts";

export interface ValidateOptions {
  /** The name `frontmatter.name` must equal (directory name, or the existing skill's name). */
  expectedName?: string;
  /** Company-specific secret patterns (see `parseExtraSecretPatterns`). */
  extraPatterns?: readonly ExtraSecretPattern[];
  /** Override bundle limits (defaults: SPEC §6). */
  limits?: Partial<BundleLimits>;
}

export interface SkillInfo {
  name: string;
  description: string;
  frontmatter: Frontmatter;
}

export interface BundleFlags {
  /** Paths of files with an executable mode bit. */
  executables: string[];
  /** `allowed-tools` from the frontmatter (lists joined with spaces). */
  allowedTools?: string;
}

export interface BundleValidationResult {
  /** True when there are no errors and no unsuppressed secret findings. */
  ok: boolean;
  /** Present when SKILL.md frontmatter parsed and has string name + description (even if other checks failed). */
  skill: SkillInfo | null;
  /** Empty if the bundle could not be unpacked. */
  manifest: ManifestEntry[];
  /** sha256 (hex) of the bundle bytes as given. */
  sha256: string;
  /** Size of the bundle bytes as given. */
  sizeBytes: number;
  fileCount: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  /** Unsuppressed secret findings (these block publishing unless acknowledged). */
  findings: Finding[];
  /** Findings suppressed by `shareskill:allow-secret` (record in the audit log). */
  suppressed: Finding[];
  flags: BundleFlags;
  /** Unpacked files (empty if unpacking failed). */
  files: BundleFile[];
  /** SKILL.md text, when present and valid UTF-8. */
  skillMd: string | null;
}

export interface FilesValidationResult extends BundleValidationResult {
  /** The packed .tar.gz bytes that were validated (store these). */
  bundle: Uint8Array;
}

function prefixFrontmatterPath(issue: ValidationIssue): ValidationIssue {
  return { ...issue, path: issue.path ? `SKILL.md#${issue.path}` : "SKILL.md" };
}

const LINK_RE = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

/** Warn about relative markdown links in SKILL.md that point to files missing from the bundle. */
function brokenReferences(body: string, paths: Set<string>): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const dirs = new Set<string>();
  for (const p of paths) {
    const segs = p.split("/");
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
  }
  const reported = new Set<string>();
  for (const m of body.matchAll(LINK_RE)) {
    let target = m[1]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("/")) continue;
    target = target.split("#")[0]!.split("?")[0]!;
    try {
      target = decodeURIComponent(target);
    } catch {
      // keep as-is
    }
    const segs: string[] = [];
    let escapes = false;
    for (const s of target.split("/")) {
      if (s === "" || s === ".") continue;
      if (s === "..") {
        if (segs.length === 0) escapes = true;
        segs.pop();
      } else segs.push(s);
    }
    const norm = segs.join("/");
    if (!norm || reported.has(norm)) continue;
    if (escapes || (!paths.has(norm) && !dirs.has(norm))) {
      reported.add(norm);
      out.push({
        code: "broken_reference",
        message: `SKILL.md links to "${m[1]}", which is not in the bundle`,
        path: "SKILL.md",
      });
    }
  }
  return out;
}

/**
 * Validates a .tar.gz bundle. Never throws for invalid input: all problems
 * are reported in `errors` (bundle and frontmatter), `warnings` and
 * `findings`.
 */
export async function validateBundle(bytes: Uint8Array, opts: ValidateOptions = {}): Promise<BundleValidationResult> {
  const sha256 = await sha256Hex(bytes);
  const result: BundleValidationResult = {
    ok: false,
    skill: null,
    manifest: [],
    sha256,
    sizeBytes: bytes.length,
    fileCount: 0,
    errors: [],
    warnings: [],
    findings: [],
    suppressed: [],
    flags: { executables: [] },
    files: [],
    skillMd: null,
  };

  let files: BundleFile[];
  try {
    files = (await unpackBundle(bytes, opts.limits)).files;
  } catch (err) {
    if (err instanceof BundleError) result.errors.push(...err.issues);
    else result.errors.push({ code: "bundle_invalid", message: `Could not read bundle: ${String(err)}`, path: "" });
    return result;
  }
  result.files = files;
  result.fileCount = files.length;
  result.manifest = await buildManifest(files);
  result.flags.executables = files.filter((f) => f.executable).map((f) => f.path);

  const skillMdFile = files.find((f) => f.path === "SKILL.md");
  if (!skillMdFile) {
    const wrongCase = files.find((f) => f.path.toLowerCase() === "skill.md");
    const nested = files.find((f) => f.path.endsWith("/SKILL.md"));
    result.errors.push({
      code: "skill_md_missing",
      message: wrongCase
        ? `SKILL.md must be named exactly "SKILL.md" (found "${wrongCase.path}")`
        : nested
          ? `SKILL.md must be at the root of the bundle (found "${nested.path}"; bundle the skill directory's contents, not its parent)`
          : "SKILL.md is missing from the root of the bundle",
      path: "SKILL.md",
    });
  } else {
    const text = utf8Decode(skillMdFile.data);
    result.skillMd = text;
    const v = validateSkillMd(text, opts.expectedName !== undefined ? { expectedName: opts.expectedName } : {});
    result.errors.push(...v.errors.map(prefixFrontmatterPath));
    result.warnings.push(...v.warnings.map(prefixFrontmatterPath));
    const fm = v.parsed.frontmatter;
    if (fm && typeof fm.name === "string" && typeof fm.description === "string") {
      result.skill = { name: fm.name, description: fm.description, frontmatter: fm };
    }
    const allowed = allowedToolsString(fm);
    if (allowed !== undefined) result.flags.allowedTools = allowed;
    if (v.parsed.errors.length === 0) {
      result.warnings.push(...brokenReferences(v.parsed.body, new Set(files.map((f) => f.path))));
    }
  }

  const scan = scanFiles(files, opts.extraPatterns ? { extraPatterns: opts.extraPatterns } : {});
  result.findings = scan.findings;
  result.suppressed = scan.suppressed;
  result.ok = result.errors.length === 0 && result.findings.length === 0;
  return result;
}

/**
 * Packs files into a deterministic bundle, then validates it (inline-files
 * publish path). The returned `bundle` is the exact bytes `sha256` covers.
 */
export async function validateFiles(
  files: readonly BundleInputFile[],
  opts: ValidateOptions = {},
): Promise<FilesValidationResult> {
  let bundle: Uint8Array;
  try {
    bundle = await packBundle(files);
  } catch (err) {
    const empty = new Uint8Array(0);
    return {
      ok: false,
      skill: null,
      manifest: [],
      sha256: await sha256Hex(empty),
      sizeBytes: 0,
      fileCount: 0,
      errors: [{ code: "bundle_pack_failed", message: `Could not pack files: ${String(err)}`, path: "" }],
      warnings: [],
      findings: [],
      suppressed: [],
      flags: { executables: [] },
      files: [],
      skillMd: null,
      bundle: empty,
    };
  }
  const result = await validateBundle(bundle, opts);
  return { ...result, bundle };
}
