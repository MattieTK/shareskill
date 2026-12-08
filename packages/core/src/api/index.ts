/**
 * Wire types for the REST API (`/api/v1`, SPEC §9.2) and the shapes shared
 * with the MCP tools (§9.1). Field names are snake_case on the wire.
 *
 * Convention: `FooSchema` is the zod schema, `Foo` the inferred type.
 * Timestamps are ISO 8601 strings. Skill IDs are `@handle/skill-name`.
 */
import { z } from "zod";
import type { Finding as CoreFinding } from "../secrets/index.ts";
import type { ManifestEntry as CoreManifestEntry } from "../bundle/index.ts";
import type { ValidationIssue as CoreValidationIssue } from "../types.ts";
import { HANDLE_MAX_LENGTH, SKILL_NAME_MAX_LENGTH } from "../ids.ts";

// ---------------------------------------------------------------------------
// Primitives & enums
// ---------------------------------------------------------------------------

export const ClientSchema = z.enum(["claude-code", "codex", "opencode", "pi", "chatgpt", "other"]);
export type Client = z.infer<typeof ClientSchema>;
export const CLIENTS = ClientSchema.options;

export const VisibilitySchema = z.enum(["private", "people", "company"]);
export type Visibility = z.infer<typeof VisibilitySchema>;

/** How the viewer can see a skill. */
export const AccessSchema = z.enum(["owner", "shared_with_you", "company"]);
export type Access = z.infer<typeof AccessSchema>;

export const SearchScopeSchema = z.enum(["all", "mine", "shared_with_me", "company"]);
export type SearchScope = z.infer<typeof SearchScopeSchema>;

export const SeveritySchema = z.enum(["high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const TimestampSchema = z.string();
export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "expected lowercase hex sha256");
/** A handle (the `@namespace` of skill ids): `[a-z0-9-]`, 1–64 chars (`HANDLE_MAX_LENGTH`). */
export const HandleSchema = z
  .string()
  .regex(new RegExp(`^[a-z0-9-]{1,${HANDLE_MAX_LENGTH}}$`), `expected a handle of 1-${HANDLE_MAX_LENGTH} characters [a-z0-9-]`);
/** `@handle/skill-name`. */
export const SkillIdSchema = z
  .string()
  .regex(
    new RegExp(`^@[a-z0-9-]{1,${HANDLE_MAX_LENGTH}}\\/[a-z0-9]+(?:-[a-z0-9]+)*$`),
    "expected a skill id like @handle/skill-name",
  )
  .max(1 + HANDLE_MAX_LENGTH + 1 + SKILL_NAME_MAX_LENGTH);
export const VersionNumberSchema = z.number().int().positive();
export const EmailSchema = z.email();

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

export const UserRefSchema = z.object({
  handle: z.string(),
  email: z.string(),
  display_name: z.string().nullable().optional(),
});
export type UserRef = z.infer<typeof UserRefSchema>;

export const ManifestEntrySchema = z.object({
  path: z.string(),
  sha256: Sha256Schema,
  size: z.number().int().nonnegative(),
  executable: z.boolean(),
});
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;

export const FindingSchema = z.object({
  id: z.string(),
  rule: z.string(),
  path: z.string(),
  line: z.number().int().positive(),
  column: z.number().int().positive().optional(),
  /** Redacted; never the full secret. */
  preview: z.string(),
  severity: SeveritySchema,
  description: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ValidationIssueSchema = z.object({
  code: z.string(),
  message: z.string(),
  path: z.string(),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const BundleFlagsSchema = z.object({
  executables: z.array(z.string()),
  allowed_tools: z.string().optional(),
});
export type BundleFlags = z.infer<typeof BundleFlagsSchema>;

/** One search result row (search_skills / GET /skills). */
export const SkillSummarySchema = z.object({
  id: SkillIdSchema,
  namespace: z.string(),
  name: z.string(),
  description: z.string(),
  author: UserRefSchema,
  visibility: VisibilitySchema,
  access: AccessSchema,
  /**
   * Latest published version. Null only for a skill row with no committed
   * version (not normally visible: search hides such rows), so clients must
   * handle it.
   */
  latest_version: VersionNumberSchema.nullable(),
  updated_at: TimestampSchema,
  /** Total installs; only present for the owner. */
  install_count: z.number().int().nonnegative().optional(),
  /**
   * Whether the skill is in the viewer's MCP skill list (what `skills/list`
   * returns, MCP Skills extension). Set on search and get results.
   */
  listed: z.boolean().optional(),
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const VersionInfoSchema = z.object({
  version: VersionNumberSchema,
  sha256: Sha256Schema,
  size_bytes: z.number().int().nonnegative(),
  file_count: z.number().int().nonnegative(),
  changelog: z.string().nullable(),
  published_by: UserRefSchema.optional(),
  created_at: TimestampSchema,
});
export type VersionInfo = z.infer<typeof VersionInfoSchema>;

/** GET /skills/:ns/:name and get_skill. */
export const SkillDetailSchema = SkillSummarySchema.extend({
  /** The version the manifest/frontmatter/skill_md below belong to. */
  version: VersionNumberSchema,
  created_at: TimestampSchema,
  frontmatter: z.record(z.string(), z.unknown()),
  manifest: z.array(ManifestEntrySchema),
  /** SKILL.md text (untrusted skill content). */
  skill_md: z.string(),
  flags: BundleFlagsSchema,
  versions: z.array(VersionInfoSchema),
  /** Emails the skill is shared with; only present for the owner. */
  grants: z.array(z.string()).optional(),
});
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

export const FileDiffSchema = z.object({
  added: z.array(z.string()),
  removed: z.array(z.string()),
  modified: z.array(z.string()),
});
export type FileDiff = z.infer<typeof FileDiffSchema>;

/** An available update for an installed skill (check_updates / POST /updates). */
export const UpdateInfoSchema = z.object({
  id: SkillIdSchema,
  installed_version: VersionNumberSchema,
  latest_version: VersionNumberSchema,
  /** Versions newer than the installed one, oldest first. */
  versions: z.array(
    z.object({
      version: VersionNumberSchema,
      changelog: z.string().nullable(),
      created_at: TimestampSchema,
    }),
  ),
  /** File-level diff between the installed and latest version. */
  diff: FileDiffSchema,
});
export type UpdateInfo = z.infer<typeof UpdateInfoSchema>;

export const TransferStatusSchema = z.enum([
  "awaiting_sender",
  "awaiting_recipient",
  "accepted",
  "declined",
  "cancelled",
  "expired",
]);
export type TransferStatus = z.infer<typeof TransferStatusSchema>;

export const TransferSchema = z.object({
  id: z.string(),
  skill_id: SkillIdSchema,
  from: UserRefSchema,
  to_email: z.string(),
  status: TransferStatusSchema,
  /** Relative to the viewer. */
  direction: z.enum(["incoming", "outgoing"]),
  created_at: TimestampSchema,
  updated_at: TimestampSchema,
  expires_at: TimestampSchema,
});
export type Transfer = z.infer<typeof TransferSchema>;

export const ConfirmationRequiredSchema = z.object({
  confirmation_required: z.object({
    confirmation_id: z.string(),
    /** `/confirm/<token>` URL the user must open in a browser. */
    url: z.string(),
    message: z.string(),
  }),
});
export type ConfirmationRequired = z.infer<typeof ConfirmationRequiredSchema>;

/**
 * A confirmation-gated action the user declined (MCP elicitation) or cancelled
 * on the confirmation page; nothing changed. REST answers this with HTTP 200.
 */
export const CancelledSchema = z.object({
  cancelled: z.literal(true),
  message: z.string(),
});
export type Cancelled = z.infer<typeof CancelledSchema>;

export const ErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

/** `error.details` when `error.code === "validation_failed"` (HTTP 422). */
export const ValidationFailedDetailsSchema = z.object({
  errors: z.array(ValidationIssueSchema),
  warnings: z.array(ValidationIssueSchema),
});
export type ValidationFailedDetails = z.infer<typeof ValidationFailedDetailsSchema>;

/** Inline file for MCP `publish_skill` (exactly one of content / content_base64). */
export const InlineFileSchema = z
  .object({
    path: z.string().min(1),
    content: z.string().optional(),
    content_base64: z.string().optional(),
    executable: z.boolean().optional(),
  })
  .refine((f) => (f.content === undefined) !== (f.content_base64 === undefined), {
    message: "set exactly one of content or content_base64",
  });
export type InlineFile = z.infer<typeof InlineFileSchema>;

// ---------------------------------------------------------------------------
// Path params
// ---------------------------------------------------------------------------

/** `:ns/:name` path params (`ns` is the handle without `@`). */
export const SkillPathParamsSchema = z.object({
  ns: HandleSchema,
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(SKILL_NAME_MAX_LENGTH),
});
export type SkillPathParams = z.infer<typeof SkillPathParamsSchema>;

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

/** GET /api/v1/me */
export const MeResponseSchema = z.object({
  email: z.string(),
  handle: z.string(),
  display_name: z.string().nullable(),
  is_admin: z.boolean(),
  counts: z.object({
    skills_owned: z.number().int().nonnegative(),
    shared_with_me: z.number().int().nonnegative(),
    /** Company-wide skills owned by others. */
    company_skills: z.number().int().nonnegative().optional(),
    installs: z.number().int().nonnegative(),
  }),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** GET /api/v1/skills?q=&scope=&limit= (query strings are coerced). */
export const SearchSkillsQuerySchema = z.object({
  q: z.string().optional(),
  scope: SearchScopeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type SearchSkillsQuery = z.infer<typeof SearchSkillsQuerySchema>;

export const SearchSkillsResponseSchema = z.object({
  skills: z.array(SkillSummarySchema),
});
export type SearchSkillsResponse = z.infer<typeof SearchSkillsResponseSchema>;

/** GET /api/v1/skills/:ns/:name?version= */
export const GetSkillQuerySchema = z.object({
  version: z.coerce.number().int().positive().optional(),
});
export type GetSkillQuery = z.infer<typeof GetSkillQuerySchema>;
export const GetSkillResponseSchema = SkillDetailSchema;
export type GetSkillResponse = SkillDetail;

/** POST /api/v1/skills/:ns/:name/download */
export const DownloadRequestSchema = z.object({
  version: VersionNumberSchema.optional(),
  client: ClientSchema.optional(),
});
export type DownloadRequest = z.infer<typeof DownloadRequestSchema>;

export const DownloadResponseSchema = z.object({
  id: SkillIdSchema,
  /** Signed `/b/dl/<token>` URL, valid for 5 minutes. */
  url: z.string(),
  sha256: Sha256Schema,
  version: VersionNumberSchema,
  manifest: z.array(ManifestEntrySchema),
  flags: BundleFlagsSchema,
  expires_at: TimestampSchema.optional(),
});
export type DownloadResponse = z.infer<typeof DownloadResponseSchema>;

/** POST /api/v1/uploads */
export const CreateUploadRequestSchema = z.object({
  /** Optional hints, checked again at finalize. */
  size_bytes: z.number().int().positive().optional(),
  sha256: Sha256Schema.optional(),
});
export type CreateUploadRequest = z.infer<typeof CreateUploadRequestSchema>;

export const CreateUploadResponseSchema = z.object({
  upload_id: z.string(),
  /** Signed single-use `/b/ul/<token>` URL (PUT the .tar.gz body), valid for 5 minutes. */
  url: z.string(),
  expires_at: TimestampSchema.optional(),
  max_bytes: z.number().int().positive().optional(),
});
export type CreateUploadResponse = z.infer<typeof CreateUploadResponseSchema>;

/** POST /api/v1/uploads/:id/finalize (also the publish options of the MCP `publish_skill` / `finalize_upload` tools). */
export const FinalizeUploadRequestSchema = z.object({
  /** Existing skill to publish a new version of; only needed when you own several skills with this name. */
  id: SkillIdSchema.optional(),
  acknowledge_findings: z.array(z.string()).optional(),
  confirmation_id: z.string().optional(),
  changelog: z.string().max(10_000).optional(),
  /** Only applied when the skill is created; default `private`. */
  visibility: VisibilitySchema.optional(),
});
export type FinalizeUploadRequest = z.infer<typeof FinalizeUploadRequestSchema>;

export const PublishSuccessSchema = z.object({
  skill: SkillSummarySchema,
  version: VersionInfoSchema,
  warnings: z.array(ValidationIssueSchema).optional(),
  /** Notes for the caller, e.g. that `visibility: company` was not applied at publish time. */
  message: z.string().optional(),
});
export type PublishSuccess = z.infer<typeof PublishSuccessSchema>;

/** Publish blocked by secret findings: re-call with `acknowledge_findings`. */
export const PublishFindingsSchema = z.object({
  findings: z.array(FindingSchema),
  suppressed: z.array(FindingSchema).optional(),
  warnings: z.array(ValidationIssueSchema).optional(),
  message: z.string().optional(),
});
export type PublishFindings = z.infer<typeof PublishFindingsSchema>;

/**
 * Finalize response: `{skill, version}` | `{findings}` | `{confirmation_required}`.
 * Validation errors are returned as an ErrorBody (422, code `validation_failed`).
 */
export const FinalizeUploadResponseSchema = z.union([
  PublishSuccessSchema,
  PublishFindingsSchema,
  ConfirmationRequiredSchema,
]);
export type FinalizeUploadResponse = z.infer<typeof FinalizeUploadResponseSchema>;

/** POST /api/v1/skills/:ns/:name/share */
export const ShareRequestSchema = z.object({
  emails: z.array(EmailSchema).optional(),
  visibility: VisibilitySchema.optional(),
  confirmation_id: z.string().optional(),
});
export type ShareRequest = z.infer<typeof ShareRequestSchema>;

/** What happened about an invite email for one shared address. */
export const InviteStatusSchema = z.enum([
  "sent",
  "already_member",
  "skipped_private",
  "rate_limited_recipient",
  "rate_limited_sender",
  "not_company_email",
  "failed",
]);
export type InviteStatus = z.infer<typeof InviteStatusSchema>;

export const ShareResultSchema = z.object({
  skill: SkillSummarySchema,
  /** The skill's visibility after this call (same as `skill.visibility`). */
  visibility: VisibilitySchema.optional(),
  /** All emails the skill is now shared with. */
  grants: z.array(z.string()),
  /** Emails newly added in this call. */
  added: z.array(z.string()).optional(),
  /** Emails that were sent an invite in this call. */
  invited: z.array(z.string()),
  /** Per requested email: what happened about an invite. */
  invite_status: z.record(z.string(), InviteStatusSchema).optional(),
  /** Plain-language statement of who can now see the skill. */
  effect: z.string().optional(),
});
export type ShareResult = z.infer<typeof ShareResultSchema>;

/** 200 ShareResult | 202 ConfirmationRequired | 200 Cancelled. */
export const ShareResponseSchema = z.union([ShareResultSchema, ConfirmationRequiredSchema, CancelledSchema]);
export type ShareResponse = z.infer<typeof ShareResponseSchema>;

/** POST /api/v1/skills/:ns/:name/unshare */
export const UnshareRequestSchema = z.object({
  emails: z.array(EmailSchema).min(1),
});
export type UnshareRequest = z.infer<typeof UnshareRequestSchema>;

export const UnshareResponseSchema = z.object({
  skill: SkillSummarySchema,
  visibility: VisibilitySchema.optional(),
  grants: z.array(z.string()),
  /** Emails whose grant was removed in this call. */
  removed: z.array(z.string()).optional(),
  effect: z.string().optional(),
});
export type UnshareResponse = z.infer<typeof UnshareResponseSchema>;

/** DELETE /api/v1/skills/:ns/:name */
export const DeleteSkillRequestSchema = z.object({
  confirmation_id: z.string().optional(),
});
export type DeleteSkillRequest = z.infer<typeof DeleteSkillRequestSchema>;

export const DeleteSkillResultSchema = z.object({
  deleted: z.literal(true),
  id: SkillIdSchema,
  /** Must state that installed copies are not removed. */
  message: z.string(),
  /** Open transfers of the skill that the delete cancelled. */
  cancelled_transfers: z.array(z.string()).optional(),
});
export type DeleteSkillResult = z.infer<typeof DeleteSkillResultSchema>;

/** 200 DeleteSkillResult | 202 ConfirmationRequired | 200 Cancelled. */
export const DeleteSkillResponseSchema = z.union([DeleteSkillResultSchema, ConfirmationRequiredSchema, CancelledSchema]);
export type DeleteSkillResponse = z.infer<typeof DeleteSkillResponseSchema>;

/** POST /api/v1/skills/:ns/:name/transfer */
export const TransferRequestSchema = z.object({
  to_email: EmailSchema,
  confirmation_id: z.string().optional(),
});
export type TransferRequest = z.infer<typeof TransferRequestSchema>;

/** Whether the recipient of a transfer was emailed (they see it in `GET /transfers` either way). */
export const NotificationStatusSchema = z.enum(["sent", "rate_limited_sender", "not_company_email", "failed"]);
export type NotificationStatus = z.infer<typeof NotificationStatusSchema>;

export const TransferResultSchema = z.object({
  transfer: TransferSchema,
  message: z.string().optional(),
  notification_status: NotificationStatusSchema.optional(),
});
export type TransferResult = z.infer<typeof TransferResultSchema>;

/** 200 TransferResult | 202 ConfirmationRequired | 200 Cancelled. */
export const TransferResponseSchema = z.union([TransferResultSchema, ConfirmationRequiredSchema, CancelledSchema]);
export type TransferResponse = z.infer<typeof TransferResponseSchema>;

/** GET /api/v1/transfers */
export const ListTransfersResponseSchema = z.object({
  transfers: z.array(TransferSchema),
});
export type ListTransfersResponse = z.infer<typeof ListTransfersResponseSchema>;

/** POST /api/v1/transfers/:id */
export const RespondTransferRequestSchema = z.object({
  accept: z.boolean(),
});
export type RespondTransferRequest = z.infer<typeof RespondTransferRequestSchema>;

export const RespondTransferResponseSchema = z.object({
  transfer: TransferSchema,
  message: z.string().optional(),
});
export type RespondTransferResponse = z.infer<typeof RespondTransferResponseSchema>;

/** POST /api/v1/transfers/:id/cancel (sender only; no body). */
export const CancelTransferRequestSchema = z.object({});
export type CancelTransferRequest = z.infer<typeof CancelTransferRequestSchema>;
export const CancelTransferResponseSchema = z.object({
  transfer: TransferSchema,
  message: z.string(),
});
export type CancelTransferResponse = z.infer<typeof CancelTransferResponseSchema>;

/** POST /api/v1/updates */
export const InstalledSkillRefSchema = z.object({
  id: SkillIdSchema,
  version: VersionNumberSchema,
});
export type InstalledSkillRef = z.infer<typeof InstalledSkillRefSchema>;

export const CheckUpdatesRequestSchema = z.object({
  installed: z.array(InstalledSkillRefSchema).max(1000),
});
export type CheckUpdatesRequest = z.infer<typeof CheckUpdatesRequestSchema>;

/**
 * An installed skill the caller can no longer see (deleted, unshared, made
 * private, or unknown); deliberately indistinguishable from an id that never
 * existed.
 */
export const UnavailableSkillSchema = z.object({
  id: z.string(),
  status: z.literal("unavailable"),
});
export type UnavailableSkill = z.infer<typeof UnavailableSkillSchema>;

export const CheckUpdatesResponseSchema = z.object({
  updates: z.array(UpdateInfoSchema),
  unavailable: z.array(UnavailableSkillSchema).optional(),
});
export type CheckUpdatesResponse = z.infer<typeof CheckUpdatesResponseSchema>;

/** POST /api/v1/installs (records an install or heartbeat) */
export const RecordInstallRequestSchema = z.object({
  id: SkillIdSchema,
  version: VersionNumberSchema,
  client: ClientSchema,
});
export type RecordInstallRequest = z.infer<typeof RecordInstallRequestSchema>;

export const RecordInstallResponseSchema = z.object({
  ok: z.literal(true),
});
export type RecordInstallResponse = z.infer<typeof RecordInstallResponseSchema>;

/** GET /api/v1/skills/:ns/:name/stats (owner only) */
export const SkillStatsSchema = z.object({
  id: SkillIdSchema,
  total_installs: z.number().int().nonnegative(),
  by_version: z.array(z.object({ version: VersionNumberSchema, installs: z.number().int().nonnegative() })),
  by_client: z.array(z.object({ client: ClientSchema, installs: z.number().int().nonnegative() })),
  /** Distinct colleagues (not the owner) who loaded the skill's SKILL.md over MCP (Skills extension). Always set by the Worker. */
  mcp_users: z.number().int().nonnegative().optional(),
  /** The same, per version (newest first). Always set by the Worker. */
  mcp_users_by_version: z.array(z.object({ version: VersionNumberSchema, users: z.number().int().nonnegative() })).optional(),
});
export type SkillStats = z.infer<typeof SkillStatsSchema>;
export const SkillStatsResponseSchema = SkillStatsSchema;
export type SkillStatsResponse = SkillStats;

/** GET /api/v1/stats and skill_stats() with no id: stats for every live skill the caller owns. */
export const SkillStatsListResponseSchema = z.object({
  skills: z.array(SkillStatsSchema),
});
export type SkillStatsListResponse = z.infer<typeof SkillStatsListResponseSchema>;

/** PUT /api/v1/skills/:ns/:name/listed and set_skill_listed: whether the skill is in your MCP skill list and its version pinning. */
export const SetSkillListedRequestSchema = z.object({
  listed: z.boolean(),
  /** Pin the MCP-served copy to a specific published version (or upgrade to latest). */
  version: VersionNumberSchema.optional(),
  /** When true, always serve the latest version over MCP instead of pinning. */
  auto_update: z.boolean().optional(),
});
export type SetSkillListedRequest = z.infer<typeof SetSkillListedRequestSchema>;

export const SetSkillListedResponseSchema = z.object({
  id: SkillIdSchema,
  listed: z.boolean(),
  /** Whether the skill is in the list without a choice: your own skills and skills shared with you by email. */
  listed_by_default: z.boolean(),
  /** Version served over MCP when pinned; null when tracking latest. */
  pinned_version: VersionNumberSchema.nullable().optional(),
  /** Whether this skill tracks the latest published version automatically over MCP. */
  auto_update: z.boolean().optional(),
  /** Latest published version of the skill. */
  latest_version: VersionNumberSchema.nullable().optional(),
  /** Plain-language statement of the result. */
  effect: z.string(),
});
export type SetSkillListedResponse = z.infer<typeof SetSkillListedResponseSchema>;

/** GET /api/v1/confirmations/:id */
export const ConfirmationStatusSchema = z.enum([
  /** Waiting for the user to open the URL and confirm. */
  "pending",
  /** Confirmed in the browser; re-call the action with `confirmation_id`. */
  "confirmed",
  /** The confirmed action has run (confirmation consumed). */
  "used",
  "cancelled",
  "expired",
]);
export type ConfirmationStatus = z.infer<typeof ConfirmationStatusSchema>;

export const ConfirmationStatusResponseSchema = z.object({
  id: z.string(),
  status: ConfirmationStatusSchema,
  action: z.string(),
  expires_at: TimestampSchema,
});
export type ConfirmationStatusResponse = z.infer<typeof ConfirmationStatusResponseSchema>;

// ---------------------------------------------------------------------------
// Type guards for union responses
// ---------------------------------------------------------------------------

export function isConfirmationRequired(v: unknown): v is ConfirmationRequired {
  return typeof v === "object" && v !== null && "confirmation_required" in v;
}

export function isCancelled(v: unknown): v is Cancelled {
  return typeof v === "object" && v !== null && (v as { cancelled?: unknown }).cancelled === true;
}

export function isErrorBody(v: unknown): v is ErrorBody {
  return typeof v === "object" && v !== null && "error" in v;
}

export function isPublishFindings(v: unknown): v is PublishFindings {
  return typeof v === "object" && v !== null && "findings" in v && !("skill" in v);
}

// ---------------------------------------------------------------------------
// Compile-time checks: core types and wire types stay in sync.
// ---------------------------------------------------------------------------

type Assert<T extends true> = T;
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type _ManifestInSync = Assert<Mutual<CoreManifestEntry, ManifestEntry>>;
export type _ValidationIssueInSync = Assert<Mutual<CoreValidationIssue, ValidationIssue>>;
export type _FindingAssignable = Assert<CoreFinding extends Finding ? true : false>;

/** Converts core `BundleFlags` (`allowedTools`) to the wire shape (`allowed_tools`). */
export function toApiFlags(flags: { executables: readonly string[]; allowedTools?: string | undefined }): BundleFlags {
  return flags.allowedTools !== undefined
    ? { executables: [...flags.executables], allowed_tools: flags.allowedTools }
    : { executables: [...flags.executables] };
}
