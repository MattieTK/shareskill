/** File-type allowlist for bundle contents (SPEC §6). */

export type FileKind = "text" | "image";

/** Extensions (lowercase, without the dot) accepted as UTF-8 text. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  // docs & data
  "md", "markdown", "mdx", "txt", "text", "rst", "adoc", "org", "tex", "bib",
  "json", "jsonc", "json5", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "properties", "xml", "csv", "tsv", "html", "htm", "css", "scss", "sass", "less", "svg",
  "ipynb", "patch", "diff", "graphql", "gql", "proto", "prisma",
  // templates
  "j2", "jinja", "jinja2", "tmpl", "tpl", "hbs", "mustache", "liquid", "ejs", "erb",
  // scripts & code
  "py", "pyi", "sh", "bash", "zsh", "fish", "ps1", "psm1",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte",
  "rb", "go", "rs", "java", "kt", "kts", "scala", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
  "php", "pl", "pm", "lua", "r", "jl", "ex", "exs", "erl", "hs", "ml", "clj", "dart", "zig", "nim",
  "sql", "tf", "tfvars.example", "hcl", "nix", "gradle", "cmake", "mk", "awk", "sed", "vim",
  // examples of env files (real .env files are rejected)
  "env.example", "env.sample", "env.template",
]);

/** Image extensions accepted as binary files (SVG is treated as text). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** Extensionless or dot-file names accepted as text (compared case-insensitively). */
export const TEXT_FILENAMES: ReadonlySet<string> = new Set([
  "license", "licence", "copying", "notice", "authors", "contributors", "readme", "changelog", "changes",
  "makefile", "gnumakefile", "dockerfile", "containerfile", "gemfile", "rakefile", "procfile",
  "justfile", "brewfile", "pipfile", "vagrantfile",
  ".gitignore", ".gitattributes", ".editorconfig", ".prettierrc", ".prettierignore", ".eslintrc",
  ".eslintignore", ".npmignore", ".dockerignore", ".nvmrc", ".node-version", ".python-version",
  ".ruby-version", ".tool-versions", ".env.example", ".env.sample", ".env.template",
]);

export type FileTypeResult =
  | { allowed: true; kind: FileKind }
  | { allowed: false; reason: string };

/**
 * Classifies a bundle path by name. Extensionless files that are not on the
 * name allowlist are accepted only if they start with a `#!` shebang
 * (scripts); pass `data` to enable that check.
 */
export function classifyFile(path: string, data?: Uint8Array): FileTypeResult {
  const base = (path.split("/").pop() ?? path).toLowerCase();
  if (TEXT_FILENAMES.has(base)) return { allowed: true, kind: "text" };
  for (const ext of TEXT_EXTENSIONS) {
    if (ext.includes(".") && base.endsWith(`.${ext}`)) return { allowed: true, kind: "text" };
  }
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (ext && TEXT_EXTENSIONS.has(ext)) return { allowed: true, kind: "text" };
  if (ext && IMAGE_EXTENSIONS.has(ext)) return { allowed: true, kind: "image" };
  if (!ext && data && data.length >= 2 && data[0] === 0x23 && data[1] === 0x21) {
    return { allowed: true, kind: "text" };
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return {
      allowed: false,
      reason: "environment files (.env) are not allowed in skills; ship a .env.example with placeholder values instead",
    };
  }
  return {
    allowed: false,
    reason: ext
      ? `files with the .${ext} extension are not allowed; skills may contain text files (md, txt, json, yaml, toml, py, sh, js, ts, …) and images (png, jpg, jpeg, gif, svg, webp)`
      : "extensionless files are only allowed for well-known names (LICENSE, Makefile, Dockerfile, …) or scripts starting with #!",
  };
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
