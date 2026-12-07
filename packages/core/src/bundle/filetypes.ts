/** File-type classification for bundle contents (SPEC §6). */

export type FileKind = "text" | "image";

/** Image extensions accepted as binary files (SVG is treated as text). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** Suffixes that exempt an env file from the `.env` denylist. */
const ENV_EXAMPLE_SUFFIXES = [".example", ".sample", ".template"];

/** Extensions rejected outright: compiled binaries, archives and key/certificate containers. */
export const DISALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  // compiled binaries & bytecode
  "exe", "dll", "so", "dylib", "bin", "wasm", "class", "pyc", "pyo", "o", "obj", "a", "lib",
  // archives
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
  // key & certificate stores
  "pem", "key", "p12", "pfx", "jks", "keystore", "der", "crt",
]);

export type FileTypeResult =
  | { allowed: true; kind: FileKind }
  | { allowed: false; reason: string };

function isDisallowedEnvFile(base: string): boolean {
  if (base === ".env") return true;
  if (!base.startsWith(".env.")) return false;
  return !ENV_EXAMPLE_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

/**
 * Classifies a bundle path by name. Supported images are classified as
 * `"image"` (verified against magic bytes during unpack); `.env` files and
 * disallowed binary/key extensions are rejected; all other paths are
 * classified as `"text"` and validated as strict UTF-8 without NUL bytes and
 * within `maxTextFileBytes` during unpack.
 */
export function classifyFile(path: string, _data?: Uint8Array): FileTypeResult {
  const base = (path.split("/").pop() ?? path).toLowerCase();
  if (isDisallowedEnvFile(base)) {
    return {
      allowed: false,
      reason: "environment files (.env) are not allowed in skills; ship a .env.example with placeholder values instead",
    };
  }
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (ext && IMAGE_EXTENSIONS.has(ext)) return { allowed: true, kind: "image" };
  if (ext && DISALLOWED_EXTENSIONS.has(ext)) {
    return {
      allowed: false,
      reason: `files with the .${ext} extension are not allowed; skills may contain UTF-8 text files and images (png, jpg, jpeg, gif, webp)`,
    };
  }
  return { allowed: true, kind: "text" };
}

/** Checks that image bytes match their extension (prevents smuggling binaries as images). */
export function imageMatchesExtension(path: string, data: Uint8Array): boolean {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const startsWith = (sig: number[], at = 0) => sig.every((b, i) => data[at + i] === b);
  switch (ext) {
    case "png":
      return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpg":
    case "jpeg":
      return startsWith([0xff, 0xd8, 0xff]);
    case "gif":
      return startsWith([0x47, 0x49, 0x46, 0x38]);
    case "webp":
      return startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8);
    default:
      return false;
  }
}
