# @shareskill/core

Shared, platform-neutral logic for shareskill: the bundle format (tar.gz), SKILL.md frontmatter parsing and validation, secret scanning, skill package validation, IDs, the REST wire types, the local client table and the `{{ORIGIN}}` placeholder filler.

- **Runtimes:** Cloudflare Workers and Node 22+. Only Web APIs are used: `CompressionStream`/`DecompressionStream`, `crypto.subtle`, `TextEncoder`/`TextDecoder`, `atob`/`btoa`. There are no `node:*` imports and no `Buffer`.
- **Dependencies:** `zod` (used by `@shareskill/core/api` only).
- **Consumption:** the package exports TypeScript sources (`"."` → `src/index.ts`, `"./api"` → `src/api/index.ts`). Relative imports use `.ts` extensions and only erasable syntax, so the sources work with bundlers (Vite, esbuild) and with Node's type stripping.
  - Consumers need `allowImportingTsExtensions` (or a bundler) and either the `DOM` lib, Workers types or `@types/node` for the stream, crypto and encoding globals.

```ts
import { validateBundle, packBundle, parseSkillId } from "@shareskill/core";
import { FinalizeUploadRequestSchema, type SkillSummary } from "@shareskill/core/api";
```

Scripts: `pnpm --filter @shareskill/core typecheck` (src with no Node types, then src + tests with Node types) and `pnpm --filter @shareskill/core test`.

---

## Validation issues

```ts
interface ValidationIssue { code: string; message: string; path: string }
interface ValidationReport { errors: ValidationIssue[]; warnings: ValidationIssue[] }
```

What `path` refers to:

| Source | `path` |
|---|---|
| bundle issues | the file path inside the bundle, or `""` for the whole bundle |
| `validateFrontmatter`, `parseSkillMd`, `validateSkillMd` | the frontmatter key path, e.g. `name` or `metadata.version` (`""` for the whole document) |
| `validateBundle`, `validateFiles` | frontmatter issues are prefixed: `SKILL.md#name`, or `SKILL.md` for document-level issues |

---

## Bundle (`src/bundle/`)

A bundle is a gzipped POSIX ustar tar with `SKILL.md` at its root (SPEC §6).

```ts
interface BundleInputFile { path: string; data: Uint8Array; executable?: boolean }
interface BundleFile { path: string; data: Uint8Array; size: number; executable: boolean; kind: "text" | "image" }
interface UnpackResult { files: BundleFile[]; skipped: string[] }
interface ManifestEntry { path: string; sha256: string; size: number; executable: boolean }
interface BundleLimits {
  maxCompressedBytes: number;   // default 5 MiB
  maxUncompressedBytes: number; // default 16 MiB (sum of file contents; the MCP Skills extension limit)
  maxFiles: number;             // default 500
  maxTextFileBytes: number;     // default 1 MiB
  maxPathBytes: number;         // default 1024
}
const DEFAULT_BUNDLE_LIMITS: Readonly<BundleLimits>;
// For unpacking bundles accepted earlier (downloads, installs, serving files): allows the
// pre-v1.1 20 MiB uncompressed limit so older bundles stay readable. Publishing uses the defaults.
const STORED_BUNDLE_READ_LIMITS: Readonly<Partial<BundleLimits>>;

function packBundle(files: readonly BundleInputFile[]): Promise<Uint8Array>;
function unpackBundle(bytes: Uint8Array, limits?: Partial<BundleLimits>): Promise<UnpackResult>; // throws BundleError
function buildManifest(files: readonly { path: string; data: Uint8Array; executable?: boolean }[]): Promise<ManifestEntry[]>;
function sha256Hex(bytes: Uint8Array): Promise<string>;

class BundleError extends Error { readonly code: string; readonly issues: ValidationIssue[] }

// Inline MCP publish files ({path, content | content_base64, executable?})
interface InlineFile { path: string; content?: string; content_base64?: string; executable?: boolean }
function decodeInlineFiles(files: readonly InlineFile[]): BundleInputFile[]; // throws BundleError

// Lower-level helpers
function gzip(bytes: Uint8Array): Promise<Uint8Array>;
function gunzip(bytes: Uint8Array, maxOutputBytes?: number): Promise<Uint8Array>; // throws BundleError
function isGzip(bytes: Uint8Array): boolean;
function readTar(tar: Uint8Array): TarEntry[];            // no policy, applies pax/GNU long names
function writeTar(entries: readonly TarWriteEntry[]): Uint8Array;
function parsePaxRecords(data: Uint8Array): Record<string, string>;
function normalizeBundlePath(raw: string, maxPathBytes?: number):
  { ok: true; path: string } | { ok: false; code: string; message: string };
function isIgnoredBundlePath(path: string): boolean;
function classifyFile(path: string, data?: Uint8Array):
  { allowed: true; kind: "text" | "image" } | { allowed: false; reason: string };
function imageMatchesExtension(path: string, data: Uint8Array): boolean;
const TEXT_EXTENSIONS: ReadonlySet<string>, IMAGE_EXTENSIONS: ReadonlySet<string>, TEXT_FILENAMES: ReadonlySet<string>;
```

### `packBundle`

The output is deterministic:

- paths are sorted
- mtime, uid and gid are 0, and the user and group names are empty
- mode is `0644`, or `0755` when `executable` is set
- there are no directory entries
- paths that don't fit the ustar name/prefix fields, or that are not ASCII, get a pax `path` record

`packBundle` does not validate paths; `unpackBundle` and `validateFiles` do. The output extracts cleanly with bsdtar and GNU tar.

### `unpackBundle`

`unpackBundle` reads what real `tar czf` produces:

- POSIX ustar (with the prefix field), pax `x`/`X` headers, and pax `g` global headers (ignored)
- GNU `L`/`K` long-name entries and the old GNU magic
- base-256 numeric fields
- a leading `./` on paths

Everything it finds wrong is collected into a single `BundleError` (`issues` holds every problem), so it never returns partial results. Codes:

| Code | Meaning |
|---|---|
| `bundle_too_large` | input is over `maxCompressedBytes` |
| `bundle_not_gzip` / `bundle_gzip_invalid` | not gzip, or corrupt gzip |
| `bundle_too_large_uncompressed` | contents over `maxUncompressedBytes`. Decompression is streamed and aborted early (zip-bomb safe) |
| `bundle_tar_invalid` | bad checksum, truncated entry, or malformed header or pax record |
| `bundle_absolute_path`, `bundle_path_traversal` (`..`), `bundle_invalid_path` | unsafe paths: backslashes, drive letters, control characters, invalid UTF-8, or over-long paths. Checked after pax and GNU long names are applied |
| `bundle_symlink`, `bundle_hardlink`, `bundle_special_file` | symlinks, hard links, devices and FIFOs |
| `bundle_unsupported_entry` | other entry types, e.g. sparse files |
| `bundle_duplicate_path` | exact duplicates, duplicates after normalizing, and paths differing only in case |
| `bundle_path_conflict` | a path that is both a file and a directory |
| `bundle_vcs_dir` | `.git/`, `.hg/` or `.svn/` content |
| `bundle_file_type` | not on the allowlist (below) |
| `bundle_file_too_large` | a text file over `maxTextFileBytes` |
| `bundle_file_not_text` | text is not valid UTF-8, or contains NUL |
| `bundle_file_content_mismatch` | image bytes don't match the extension's signature |
| `bundle_too_many_files` | more than `maxFiles` files |

**Skipped, not rejected** (listed in `skipped`):

- macOS `._*` AppleDouble files, `.DS_Store`, `__MACOSX/` and `Thumbs.db`
- directory entries
- pax metadata, including `LIBARCHIVE.xattr.*`

**File types.**

- Text: a long extension allowlist (`TEXT_EXTENSIONS`: md, txt, json, yaml/yml, toml, ini, cfg, csv, html, css, xml, svg, py, sh, bash, js/mjs/cjs/ts, rb, go, rs, sql, …), plus `env.example`, `env.sample` and `env.template`.
- Well-known extensionless names (`TEXT_FILENAMES`): LICENSE, Makefile, Dockerfile, `.gitignore`, …
- Extensionless files that start with `#!`.
- Images: png, jpg, jpeg, gif and webp, checked by magic bytes. SVG is treated as text, so it is size-limited and scanned for secrets.
- `.env` files are rejected with a specific message.

**Executables** are files with any `0o111` mode bit set (`BundleFile.executable`).

---

## Frontmatter (`src/frontmatter/`)

```ts
type Frontmatter = Record<string, unknown>;
interface ParsedSkillMd {
  frontmatter: Frontmatter | null; // null if missing, unparseable, or not a mapping
  body: string;                    // markdown after the closing ---
  raw: string;                     // YAML source between the --- lines
  errors: ValidationIssue[];       // frontmatter_missing | frontmatter_unterminated | yaml_parse_error | frontmatter_not_mapping
  warnings: ValidationIssue[];     // yaml_lenient
}
interface ValidateFrontmatterOptions { expectedName?: string }
interface SkillMdValidation extends ValidationReport { parsed: ParsedSkillMd }

function parseSkillMd(text: string): ParsedSkillMd;                      // never throws
function validateFrontmatter(fm: unknown, opts?: ValidateFrontmatterOptions): ValidationReport;
function validateSkillMd(text: string, opts?: ValidateFrontmatterOptions): SkillMdValidation;
function allowedToolsString(fm: Frontmatter | null | undefined): string | undefined;
function parseYaml(src: string): { value: unknown; warnings: { message: string; line: number }[] }; // throws YamlError
class YamlError extends Error { readonly line: number }
const KNOWN_FRONTMATTER_KEYS, DESCRIPTION_MAX_LENGTH /*1024*/, COMPATIBILITY_MAX_LENGTH /*500*/, SKILL_MD_RECOMMENDED_MAX_LINES /*500*/;
```

`parseSkillMd` accepts a BOM and CRLF line endings, and closes the frontmatter on either `---` or `...`.

### Rules ([agentskills.io/specification](https://agentskills.io/specification) and SPEC §7)

Errors:

| Field | Codes |
|---|---|
| `name` | `name_missing`, `name_type`, `name_length` (1–64), `name_charset` (`[a-z0-9-]`), `name_hyphen_edge`, `name_consecutive_hyphens`, `name_mismatch` (with `expectedName`) |
| `description` | `description_missing`, `description_type`, `description_empty`, `description_length` (≤1024 code points) |
| `license` | `license_type` (non-empty string) |
| `compatibility` | `compatibility_type`, `compatibility_length` (1–500) |
| `metadata` | `metadata_type` (must be a mapping), `metadata_value_type` (nested maps or lists) |
| `allowed-tools` | `allowed_tools_type` |

Warnings:

| Code | Raised when |
|---|---|
| `unknown_field` | any top-level key not in the spec |
| `metadata_value_not_string` | an unquoted number or boolean, e.g. `version: 1.0` |
| `allowed_tools_list` | a YAML list instead of a space-separated string |
| `name_reserved_word` | the name contains "claude" or "anthropic" |
| `description_short` | fewer than 20 characters |
| `description_xml_tags` | the description contains XML or HTML tags |
| `body_empty` | there is no body after the frontmatter |
| `skill_md_long` | more than 500 lines |
| `yaml_lenient` | an unquoted value contains `: ` |

### YAML subset

Supported:

- block maps and sequences (nested; a sequence may sit at the same indent as its key)
- plain, single-quoted and double-quoted scalars, including multi-line folding and all YAML escapes
- `|` and `>` block scalars, with `+`/`-` chomping and an indentation indicator
- flow `[...]` and `{...}` collections
- comments
- core-schema resolution: null, booleans, ints (including `0x` and `0o`), floats, `.inf` and `.nan`

Reported as `yaml_parse_error`:

- anchors, aliases, tags and directives
- multiple documents
- duplicate keys
- tab indentation
- bad indentation

Keys like `__proto__` are stored as own properties, so the parser is safe from prototype pollution.

---

## Secret scanning (`src/secrets/`)

```ts
type Severity = "high" | "medium" | "low";
interface Finding {
  id: string;          // 12 hex chars, stable hash of rule + path + line
  rule: string;        // e.g. "github-token", or "custom:<id>" for extras
  path: string;
  line: number;        // 1-based
  column: number;      // 1-based
  preview: string;     // at most the first 4 chars of the secret + "…" (fewer for short secrets)
  severity: Severity;
  description: string;
}
interface ExtraSecretPattern { id: string; regex: string; description: string; severity?: Severity } // default "high"
interface ScanOptions { extraPatterns?: readonly ExtraSecretPattern[] }
interface ScanResult { findings: Finding[]; suppressed: Finding[] }
interface ScanFile { path: string; data?: Uint8Array; text?: string; kind?: "text" | "image" }

function scanFiles(files: readonly ScanFile[], opts?: ScanOptions): ScanResult;
function scanText(path: string, text: string, opts?: ScanOptions): ScanResult;
function parseExtraSecretPatterns(json: string | undefined | null): ExtraSecretPattern[]; // for EXTRA_SECRET_PATTERNS; throws on bad input
function redactSecret(secret: string): string;
function findingId(rule: string, path: string, line: number): string;
function isPlaceholder(value: string): boolean;
function shannonEntropy(s: string): number;
const ALLOW_SECRET_MARKER = "shareskill:allow-secret";
const BUILTIN_RULES: readonly SecretRule[];
```

`scanFiles` accepts `BundleFile[]` directly. Images and binary content (NUL in the first 8 KiB) are skipped, and results are sorted by path, line and column.

**Rules**, in priority order. Only one finding is reported per text span, so weaker rules never re-flag what a stronger rule matched.

1. Provider rules:

   | Rule | Severity |
   |---|---|
   | `gcp-service-account` | high |
   | `private-key` (PEM with a real base64 body) | high |
   | `aws-access-key-id`, `aws-secret-access-key` | high |
   | `github-token`, `gitlab-token` | high |
   | `slack-webhook`, `slack-token` | high |
   | `stripe-key` | high for live keys, medium for test keys |
   | `stripe-webhook-secret` | medium |
   | `anthropic-api-key`, `openai-api-key`, `google-api-key` | high |
   | `npm-token`, `npmrc-auth-token` | high |
   | `cloudflare-api-token` (needs a keyword next to it) | high |
   | `jwt` (header must decode to JSON with `alg` or `typ`) | medium |
   | `connection-string` (password embedded in a URL) | high |

2. Custom patterns (`custom:<id>`). Capture group 1 is the secret if the pattern has one, otherwise the whole match.
3. `generic-secret-assignment` (medium): `password=`, `secret:`, `token =`, `api_key`, … with a high-entropy literal value. It ignores identifiers, expressions, paths, URLs and URNs.
4. `high-entropy-base64` (low): 40 or more characters with mixed case and digits, and entropy of at least 4.3. It ignores:
   - data URIs, SRI hashes and URLs
   - path-like or identifier-like strings
   - base64 that decodes to plain text
   - certificate and public-key PEM blocks
5. `high-entropy-hex` (low): only on lines with a secret keyword and no sha/hash/commit/checksum context, because bare hex is usually a hash.

**Placeholders are ignored**:

- `${VAR}`, `{{ … }}`, `$(…)`, `$VAR`, `<your-token>`
- `xxx`, `***`
- strings containing example/sample/changeme/your-…/dummy/fake/redacted
- repeated or low-variety characters
- `process.env` and `os.environ` lookups
- the AWS docs keys (`…EXAMPLE`)
- the jwt.io sample token

**Suppression:** a finding on a line that contains `shareskill:allow-secret` goes into `suppressed` (record these in the audit log) instead of `findings`.

**No finding ever contains the secret.** Only `preview` derives from it.

**Linear time.** Scanning is linear in the file size, so the Worker can scan a
1 MiB minified file within its CPU budget (`test/secrets.test.ts` asserts < 1 s
for 1 MiB lines of `a`, minified JS, dense high-entropy tokens and the
adversarial repetitions below; they take about 20–300 ms):

- Patterns never restart a long scan from every offset: the generic
  assignment key only starts where an identifier run starts, and its key and
  value (and the JWT segments) are taken atomically with `(?=(…))\1`, so
  inputs like `passwordpassword…` or `eyJ-eyJ-…` no longer backtrack
  (previously quadratic to cubic: 8 KB of `password` took 10 s).
- Per-match work is bounded: the entropy rule looks at most 512 characters
  back, PEM bodies are read up to 4 KiB, whole-line and whole-file facts (secret
  keyword on the line, the GCP `service_account` marker, PEM block boundaries)
  are computed once per scan (`RuleContext.memo`), and overlapping spans are
  found with a binary search.

---

## Package validation (`src/validate.ts`)

```ts
interface ValidateOptions {
  expectedName?: string;                         // frontmatter name must equal this
  extraPatterns?: readonly ExtraSecretPattern[];
  limits?: Partial<BundleLimits>;
}
interface SkillInfo { name: string; description: string; frontmatter: Frontmatter }
interface BundleFlags { executables: string[]; allowedTools?: string }
interface BundleValidationResult {
  ok: boolean;               // errors.length === 0 && findings.length === 0
  skill: SkillInfo | null;   // set when frontmatter parsed with string name + description
  manifest: ManifestEntry[]; // [] if unpack failed
  sha256: string;            // of the bytes as given
  sizeBytes: number;
  fileCount: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  findings: Finding[];       // unsuppressed: block publish unless acknowledged
  suppressed: Finding[];
  flags: BundleFlags;
  files: BundleFile[];       // unpacked files ([] if unpack failed)
  skillMd: string | null;
}
interface FilesValidationResult extends BundleValidationResult { bundle: Uint8Array } // the packed bytes to store

function validateBundle(bytes: Uint8Array, opts?: ValidateOptions): Promise<BundleValidationResult>; // never throws on bad input
function validateFiles(files: readonly BundleInputFile[], opts?: ValidateOptions): Promise<FilesValidationResult>;
```

`validateBundle` runs these steps in order:

1. Unpack. Any `BundleError` issues go into `errors`, and validation stops there.
2. Build the manifest and the executables flag.
3. Require `SKILL.md` at the root. `skill_md_missing` says whether it is missing, nested in a subdirectory, or has the wrong case.
4. Run `validateSkillMd` with `expectedName`. Its issue paths are prefixed `SKILL.md#…`.
5. Read `allowedTools`.
6. Add `broken_reference` warnings for relative markdown links to files missing from the bundle.
7. Run the secret scan.

`validateFiles` packs the files deterministically, then runs `validateBundle` on the packed bytes. If packing fails, it returns `errors: [{code: "bundle_pack_failed"}]`.

Deciding what to do with findings (acknowledged IDs, confirmation) is left to the Worker.

---

## IDs (`src/ids.ts`)

```ts
interface SkillId { namespace: string; name: string }
function parseSkillId(id: string): SkillId | null;       // "@ns/name"; leading "@" optional; null if invalid
function formatSkillId(namespace: string, name: string): string; // "@ns/name" (tolerates "@" on ns)
function isValidSkillName(name: string): boolean;        // same rules as frontmatter `name`
function checkSkillName(name: string): { code: string; message: string }[];
function isValidHandle(handle: string): boolean;         // [a-z0-9-]{1,64}
function normalizeEmail(email: string): string;          // trim + lowercase
function emailDomain(email: string): string | null;
function handleFromEmail(email: string): string;         // local part, lowercased, [^a-z0-9-] → "-", cut to 48
function handleWithSuffix(base: string, n: number): string; // n<=1 → base, else `${base}-${n}`
const SKILL_NAME_MAX_LENGTH = 64, HANDLE_MAX_LENGTH = 64, HANDLE_BASE_MAX_LENGTH = 48;
```

`HANDLE_MAX_LENGTH` (64) is the one handle limit for every component: the D1
`users.handle` CHECK, the Worker's handle allocation, `parseSkillId` and the API
schemas (`HandleSchema`, `SkillIdSchema`, `SkillPathParamsSchema`). Base handles
from `handleFromEmail` are at most 48 characters, leaving room for a collision
suffix (`-2`, …).

```ts
```

---

## API types (`@shareskill/core/api`)

Each shape has a zod schema `FooSchema` and an inferred type `Foo`. Fields are snake_case on the wire, and timestamps are ISO 8601 strings.

**Enums:**

- `ClientSchema`: `claude-code`, `codex`, `opencode`, `pi`, `chatgpt`, `other` (also exported as the `CLIENTS` array)
- `VisibilitySchema`, `AccessSchema`, `SearchScopeSchema`, `SeveritySchema`
- `TransferStatusSchema`, `ConfirmationStatusSchema` (`pending`, `confirmed`, `used`, `cancelled`, `expired`)

**Primitives:** `HandleSchema`, `SkillIdSchema` (`@handle/name`), `Sha256Schema`, `VersionNumberSchema`, `EmailSchema`, `TimestampSchema`.

**Shared shapes:**

| Schema | Fields / notes |
|---|---|
| `UserRef` | `{handle, email, display_name?}` |
| `ManifestEntry` | |
| `Finding` | |
| `ValidationIssue` | |
| `BundleFlags` | `{executables, allowed_tools?}`. Use `toApiFlags(coreFlags)` to convert from core's `allowedTools` |
| `SkillSummary` | `{id, namespace, name, description, author, visibility, access, latest_version (number \| null), updated_at, install_count?}` |
| `VersionInfo` | `{version, sha256, size_bytes, file_count, changelog, published_by?, created_at}` |
| `SkillDetail` | SkillSummary plus `{version, created_at, frontmatter, manifest, skill_md, flags, versions, grants?}` |
| `FileDiff` | `{added, removed, modified}` |
| `UpdateInfo` | `{id, installed_version, latest_version, versions[{version, changelog, created_at}], diff}` |
| `Transfer` | `{id, skill_id, from, to_email, status, direction, created_at, updated_at, expires_at}` |
| `ConfirmationRequired` | `{confirmation_required: {confirmation_id, url, message}}` (REST: HTTP 202) |
| `Cancelled` | `{cancelled: true, message}`: the user declined or cancelled the confirmation; nothing changed (REST: HTTP 200) |
| `InviteStatus` / `NotificationStatus` | what happened about an invite / transfer email |
| `UnavailableSkill` | `{id, status: "unavailable"}` |
| `ErrorBody` | `{error: {code, message, details?}}` |
| `ValidationFailedDetails` | `{errors, warnings}`: the `details` of a 422 `validation_failed` error |
| `InlineFile` | `{path, content? \| content_base64?, executable?}` |
| `SkillPathParams` | `{ns, name}` |

**Endpoints (SPEC §9.2).** Query schemas coerce numeric strings.

| Endpoint | Request | Response |
|---|---|---|
| `GET /me` | | `MeResponse {email, handle, display_name, is_admin, counts{skills_owned, shared_with_me, installs}}` |
| `GET /skills` | `SearchSkillsQuery {q?, scope?, limit?}` | `SearchSkillsResponse {skills}` |
| `GET /skills/:ns/:name` | `GetSkillQuery {version?}` | `GetSkillResponse` (= SkillDetail) |
| `POST …/download` | `DownloadRequest {version?, client?}` | `DownloadResponse {id, url, sha256, version, manifest, flags, expires_at?}` |
| `POST /uploads` | `CreateUploadRequest {size_bytes?, sha256?}` | `CreateUploadResponse {upload_id, url, expires_at?, max_bytes?}` |
| `POST /uploads/:id/finalize` | `FinalizeUploadRequest {id?, acknowledge_findings?, confirmation_id?, changelog?, visibility?}` (also the MCP publish options) | `FinalizeUploadResponse` = `PublishSuccess {skill, version: VersionInfo, warnings?, message?}` (201) \| `PublishFindings {findings, suppressed?, warnings?, message?}` (200) \| `ConfirmationRequired` (202) |
| `POST …/share` | `ShareRequest {emails?, visibility?, confirmation_id?}` | `ShareResponse` = `ShareResult {skill, visibility?, grants, added?, invited, invite_status?, effect?}` \| `ConfirmationRequired` \| `Cancelled` |
| `POST …/unshare` | `UnshareRequest {emails}` | `UnshareResponse {skill, visibility?, grants, removed?, effect?}` |
| `DELETE /skills/:ns/:name` | `DeleteSkillRequest {confirmation_id?}` (JSON body, optional) | `DeleteSkillResponse` = `DeleteSkillResult {deleted: true, id, message, cancelled_transfers?}` \| `ConfirmationRequired` \| `Cancelled` |
| `POST …/transfer` | `TransferRequest {to_email, confirmation_id?}` | `TransferResponse` = `TransferResult {transfer, message?, notification_status?}` \| `ConfirmationRequired` \| `Cancelled` |
| `GET /transfers` | | `ListTransfersResponse {transfers}` |
| `POST /transfers/:id` | `RespondTransferRequest {accept}` | `RespondTransferResponse {transfer, message?}` |
| `POST /transfers/:id/cancel` | `CancelTransferRequest {}` (sender only) | `CancelTransferResponse {transfer, message}` |
| `POST /updates` | `CheckUpdatesRequest {installed: InstalledSkillRef[]}` | `CheckUpdatesResponse {updates, unavailable?: UnavailableSkill[]}` |
| `POST /installs` | `RecordInstallRequest {id, version, client}` | `RecordInstallResponse {ok: true}` |
| `GET …/stats` | | `SkillStatsResponse {id, total_installs, by_version, by_client}` |
| `GET /stats` | | `SkillStatsListResponse {skills: SkillStats[]}`: every live skill you own (also `skill_stats()` with no id) |
| `GET /confirmations/:id` | | `ConfirmationStatusResponse {id, status, action, expires_at}` |

Validation failures on finalize are returned as `ErrorBody` with code `validation_failed` (HTTP 422) and `details: ValidationFailedDetails`.

**Type guards:** `isConfirmationRequired(v)`, `isCancelled(v)`, `isErrorBody(v)`, `isPublishFindings(v)`.

`MeResponse.counts` also has an optional `company_skills`. Objects are not
strict: unknown fields are stripped on parse rather than rejected, so the
server can add fields without breaking older CLIs; a missing or mistyped field,
or an unknown union shape, is a mismatch.

The module also makes compile-time assertions that core's `ManifestEntry`, `ValidationIssue` and `Finding` stay compatible with the wire schemas.

---

## Decisions and interpretations

- **Skill names are ASCII only.** They are restricted to `[a-z0-9-]` as SPEC §7 says. The upstream spec also allows Unicode lowercase letters; we don't, because names are part of IDs and URL paths.
- **`scanFiles` returns `{findings, suppressed}`**, not `Finding[]`, so suppressions can be reported separately.
- **The finding ID** is a synchronous cyrb53-based hash (12 hex chars) of `rule\0path\0line`. It doesn't depend on the secret value, as the spec defines.
- **`validateBundle().ok`** is false when there are unsuppressed findings. Whether acknowledged findings may publish, and whether a confirmation is required, is the Worker's call.
- **Metadata values** that are numbers or booleans are a warning, not an error, because `version: 1.0` is common. Nested maps and lists are errors. A list for `allowed-tools` is a warning and gets normalized to a string.
- **YAML leniency:** an unquoted value containing `: ` is accepted with a warning, because many hand-written SKILL.md files have this and strict parsers reject it.
- **Placeholder secrets** (the AWS `…EXAMPLE` keys, `xxx`, `${VAR}`, …) are not reported at all, rather than being reported at low severity.
- **Duplicate paths** that differ only in case are rejected, since they would clobber each other on macOS and Windows installs.
- **Images are checked by magic bytes**, so binaries can't be smuggled in as images.
- **Text files must be valid UTF-8.**
- **The tar reader caps the decompressed stream** at `maxUncompressedBytes + maxFiles × 8 KiB + 1 MiB`, to allow for headers and skipped AppleDouble files.

---

## Client table (`src/clients.ts`) and placeholders (`src/placeholders.ts`)

`CLIENT_PATHS` lists the local agent clients (`claude-code`, `codex`, `opencode`, `pi`): config dir, native user and project skills folders, the other folders each one also reads, reserved names, session-start hook location and the documentation sources the paths were verified against. Path functions take a `ClientPathContext` (`{home, env, join}`) instead of using Node APIs:

- the CLI binds it to the real home, environment and `node:path` `join` (`cli/src/clients/registry.ts`);
- the Worker's `setup_shareskill` tool uses `DISPLAY_PATH_CONTEXT` (`~`, no env, `/`), e.g. `clientDisplayPaths(clientPaths("claude-code")!)` → `{userDir: "~/.claude/skills", …}`. `GENERIC_USER_SKILLS_DIR` is `~/.agents/skills` (Codex's folder, also read by OpenCode and Pi).

`fillPlaceholders(text, origin)` replaces `{{ORIGIN}}` (the URL's origin), `{{MCP_URL}}` (`<origin>/mcp`) and `{{HOST}}` (its hostname); `unfilledPlaceholders(text)` lists any `{{NAME}}` left. The shareskill skill (`skills/shareskill/SKILL.md`) is filled with it by the Worker and by `shareskill install-self-skill`.
