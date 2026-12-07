import type { ValidationIssue } from "../types.ts";
import { base64Decode, utf8DecodeStrict, utf8Encode } from "../util/bytes.ts";
import { BundleError } from "./errors.ts";
import { classifyFile, imageMatchesExtension, type FileKind } from "./filetypes.ts";
import { gunzip, gzip } from "./gzip.ts";
import { sha256Hex } from "./hash.ts";
import { readTar, writeTar } from "./tar.ts";

export { BundleError } from "./errors.ts";
export {
  classifyFile,
  imageMatchesExtension,
  IMAGE_EXTENSIONS,
  TEXT_EXTENSIONS,
  TEXT_FILENAMES,
  type FileKind,
  type FileTypeResult,
} from "./filetypes.ts";
export { gunzip, gzip, isGzip } from "./gzip.ts";
export { sha256Hex } from "./hash.ts";
export { parsePaxRecords, readTar, writeTar, type TarEntry, type TarEntryType, type TarWriteEntry } from "./tar.ts";

const MiB = 1024 * 1024;

export interface BundleLimits {
  /** Max size of the .tar.gz bytes. Default 5 MiB. */
  maxCompressedBytes: number;
  /**
   * Max total size of all file contents. Default 16 MiB, the per-skill limit of
   * the MCP Skills extension (SEP-2640), so every published skill can be served
   * over MCP. Bundles published before v1.1 could be up to 20 MiB; read stored
   * bundles with `STORED_BUNDLE_READ_LIMITS`.
   */
  maxUncompressedBytes: number;
  /** Max number of files (directories and skipped entries don't count). Default 500. */
  maxFiles: number;
  /** Max size of a single text file. Default 1 MiB. */
  maxTextFileBytes: number;
  /** Max length of a normalized path in UTF-8 bytes. Default 1024. */
  maxPathBytes: number;
}

export const DEFAULT_BUNDLE_LIMITS: Readonly<BundleLimits> = Object.freeze({
  maxCompressedBytes: 5 * MiB,
  maxUncompressedBytes: 16 * MiB,
  maxFiles: 500,
  maxTextFileBytes: 1 * MiB,
  maxPathBytes: 1024,
});

/**
 * Limits for unpacking a bundle that was already accepted at publish time
 * (downloads, installs, serving files). Publishing uses `DEFAULT_BUNDLE_LIMITS`;
 * this only keeps bundles published under the pre-v1.1 20 MiB uncompressed
 * limit readable. Every structural check (paths, links, file types) still runs.
 */
export const STORED_BUNDLE_READ_LIMITS: Readonly<Partial<BundleLimits>> = Object.freeze({
  maxUncompressedBytes: 20 * MiB,
});

/** Input to `packBundle`. */
export interface BundleInputFile {
  path: string;
  data: Uint8Array;
  executable?: boolean;
}

/** A file extracted (and validated) by `unpackBundle`. */
export interface BundleFile {
  /** Normalized relative path, `/`-separated, no `./` prefix. */
  path: string;
  data: Uint8Array;
  size: number;
  executable: boolean;
  kind: FileKind;
}

export interface UnpackResult {
  /** Files sorted by path. */
  files: BundleFile[];
  /** Paths of entries silently skipped (macOS `._*` AppleDouble, `.DS_Store`, `__MACOSX/`). */
  skipped: string[];
}

export interface ManifestEntry {
  path: string;
  sha256: string;
  size: number;
  executable: boolean;
}

/** Inline file as accepted by the MCP `publish_skill` tool. */
export interface InlineFile {
  path: string;
  /** UTF-8 content. Exactly one of `content` / `content_base64` must be set. */
  content?: string;
  content_base64?: string;
  executable?: boolean;
}

export type PathCheck = { ok: true; path: string } | { ok: false; code: string; message: string };

/**
 * Normalizes and checks a path from a bundle: strips `./` and empty segments,
 * rejects absolute paths, `..`, backslashes, drive letters, control
 * characters, invalid UTF-8 and over-long paths. A result of `""` means the
 * archive root (e.g. a `./` directory entry).
 */
export function normalizeBundlePath(raw: string, maxPathBytes = DEFAULT_BUNDLE_LIMITS.maxPathBytes): PathCheck {
  if (raw.startsWith("/")) return { ok: false, code: "bundle_absolute_path", message: "absolute paths are not allowed" };
  if (/^[A-Za-z]:/.test(raw) || raw.includes("\\")) {
    return { ok: false, code: "bundle_invalid_path", message: "backslashes and drive letters are not allowed in paths" };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, code: "bundle_invalid_path", message: "control characters are not allowed in paths" };
  }
  if (raw.includes("�")) return { ok: false, code: "bundle_invalid_path", message: "path is not valid UTF-8" };
  const segments = raw.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) {
    return { ok: false, code: "bundle_path_traversal", message: "paths containing '..' are not allowed" };
  }
  const path = segments.join("/");
  if (utf8Encode(path).length > maxPathBytes) {
    return { ok: false, code: "bundle_invalid_path", message: `path is longer than ${maxPathBytes} bytes` };
  }
  return { ok: true, path };
}

/** True for OS junk that is skipped rather than rejected. */
export function isIgnoredBundlePath(path: string): boolean {
  const segments = path.split("/");
  const base = segments[segments.length - 1] ?? "";
  return base.startsWith("._") || base === ".DS_Store" || base === "Thumbs.db" || segments[0] === "__MACOSX";
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Creates a deterministic .tar.gz bundle: paths sorted, mtime/uid/gid 0,
 * mode 0644 (0755 when `executable`). Paths are written as given; they are
 * validated when the bundle is unpacked.
 */
export async function packBundle(files: readonly BundleInputFile[]): Promise<Uint8Array> {
  const sorted = [...files].sort((a, b) => compareStrings(a.path, b.path));
  const tar = writeTar(sorted.map((f) => ({ path: f.path, data: f.data, mode: f.executable ? 0o755 : 0o644 })));
  return gzip(tar);
}

/**
 * Unpacks and validates a .tar.gz bundle against the §6 rules. Throws
 * `BundleError` listing every problem found; never returns partial results.
 */
export async function unpackBundle(bytes: Uint8Array, limits?: Partial<BundleLimits>): Promise<UnpackResult> {
  const lim: BundleLimits = { ...DEFAULT_BUNDLE_LIMITS, ...limits };
  if (bytes.length > lim.maxCompressedBytes) {
    throw BundleError.single(
      "bundle_too_large",
      `Bundle is ${bytes.length} bytes; the limit is ${lim.maxCompressedBytes} bytes compressed`,
    );
  }
  // Allow for tar headers, padding, pax records and skipped AppleDouble files on top of file contents.
  const tarCap = lim.maxUncompressedBytes + lim.maxFiles * 8192 + MiB;
  const tar = await gunzip(bytes, tarCap);
  const entries = readTar(tar);

  const issues: ValidationIssue[] = [];
  const add = (code: string, message: string, path: string) => issues.push({ code, message, path });
  const files: BundleFile[] = [];
  const skipped: string[] = [];
  const seen = new Map<string, string>(); // lowercased path -> path
  const dirs = new Set<string>();
  let total = 0;
  let tooManyReported = false;
  let tooLargeReported = false;

  for (const entry of entries) {
    const check = normalizeBundlePath(entry.path, lim.maxPathBytes);
    if (!check.ok) {
      add(check.code, `${entry.path}: ${check.message}`, entry.path);
      continue;
    }
    const path = check.path;
    if (isIgnoredBundlePath(path)) {
      skipped.push(path);
      continue;
    }
    if (entry.type === "directory") {
      if (path) dirs.add(path);
      continue;
    }
    if (path === "") {
      add("bundle_invalid_path", "entry has an empty path", entry.path);
      continue;
    }
    switch (entry.type) {
      case "symlink":
        add("bundle_symlink", `${path}: symbolic links are not allowed`, path);
        continue;
      case "hardlink":
        add("bundle_hardlink", `${path}: hard links are not allowed`, path);
        continue;
      case "char-device":
      case "block-device":
      case "fifo":
        add("bundle_special_file", `${path}: device files and FIFOs are not allowed`, path);
        continue;
      case "unsupported":
        add("bundle_unsupported_entry", `${path}: unsupported tar entry type '${entry.typeflag}'`, path);
        continue;
      case "file":
        break;
    }

    const segments = path.split("/");
    if (segments.includes(".git") || segments.includes(".hg") || segments.includes(".svn")) {
      add("bundle_vcs_dir", `${path}: version-control directories (.git, .hg, .svn) must not be included`, path);
      continue;
    }

    const key = path.toLowerCase();
    const prev = seen.get(key);
    if (prev !== undefined) {
      add(
        "bundle_duplicate_path",
        prev === path ? `${path}: duplicate path` : `${path}: conflicts with ${prev} (paths differ only by case)`,
        path,
      );
      continue;
    }
    seen.set(key, path);

    const type = classifyFile(path, entry.data);
    if (!type.allowed) {
      add("bundle_file_type", `${path}: ${type.reason}`, path);
      continue;
    }
    if (type.kind === "text") {
      if (entry.size > lim.maxTextFileBytes) {
        add("bundle_file_too_large", `${path}: text files may be at most ${lim.maxTextFileBytes} bytes (is ${entry.size})`, path);
        continue;
      }
      if (entry.data.includes(0) || utf8DecodeStrict(entry.data) === null) {
        add("bundle_file_not_text", `${path}: text files must be valid UTF-8 without NUL bytes`, path);
        continue;
      }
    } else if (!imageMatchesExtension(path, entry.data)) {
      add("bundle_file_content_mismatch", `${path}: file content does not match its image type`, path);
      continue;
    }

    total += entry.size;
    if (files.length + 1 > lim.maxFiles) {
      if (!tooManyReported) add("bundle_too_many_files", `Bundle contains more than ${lim.maxFiles} files`, "");
      tooManyReported = true;
      continue;
    }
    if (total > lim.maxUncompressedBytes) {
      if (!tooLargeReported) {
        add("bundle_too_large_uncompressed", `Bundle contents exceed ${lim.maxUncompressedBytes} bytes uncompressed`, "");
      }
      tooLargeReported = true;
      continue;
    }
    files.push({
      path,
      data: entry.data.slice(),
      size: entry.size,
      executable: (entry.mode & 0o111) !== 0,
      kind: type.kind,
    });
  }

  // A path cannot be both a file and a directory.
  const filePaths = new Set(files.map((f) => f.path));
  for (const f of files) {
    if (dirs.has(f.path)) add("bundle_path_conflict", `${f.path}: is both a file and a directory`, f.path);
    const segs = f.path.split("/");
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i).join("/");
      if (filePaths.has(parent)) {
        add("bundle_path_conflict", `${f.path}: parent ${parent} is a file`, f.path);
        break;
      }
    }
  }

  if (issues.length > 0) throw new BundleError(issues);
  files.sort((a, b) => compareStrings(a.path, b.path));
  return { files, skipped };
}

/** Builds the manifest (sorted by path) for a set of files. */
export async function buildManifest(
  files: readonly { path: string; data: Uint8Array; executable?: boolean }[],
): Promise<ManifestEntry[]> {
  const entries = await Promise.all(
    files.map(async (f) => ({
      path: f.path,
      sha256: await sha256Hex(f.data),
      size: f.data.length,
      executable: f.executable === true,
    })),
  );
  return entries.sort((a, b) => compareStrings(a.path, b.path));
}

/**
 * Converts MCP inline files (`content` or `content_base64`) to bundle input
 * files. Throws `BundleError` (`bundle_inline_invalid`) if a file has neither
 * or both, or invalid base64.
 */
export function decodeInlineFiles(files: readonly InlineFile[]): BundleInputFile[] {
  const issues: ValidationIssue[] = [];
  const out: BundleInputFile[] = [];
  for (const f of files) {
    const hasText = typeof f.content === "string";
    const hasB64 = typeof f.content_base64 === "string";
    if (hasText === hasB64) {
      issues.push({ code: "bundle_inline_invalid", message: `${f.path}: set exactly one of content or content_base64`, path: f.path });
      continue;
    }
    let data: Uint8Array;
    if (hasText) {
      data = utf8Encode(f.content!);
    } else {
      try {
        data = base64Decode(f.content_base64!);
      } catch {
        issues.push({ code: "bundle_inline_invalid", message: `${f.path}: content_base64 is not valid base64`, path: f.path });
        continue;
      }
    }
    out.push({ path: f.path, data, executable: f.executable === true });
  }
  if (issues.length > 0) throw new BundleError(issues);
  return out;
}
