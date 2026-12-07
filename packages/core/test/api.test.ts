import { describe, expect, it } from "vitest";
import * as api from "../src/api/index.ts";
import { packBundle, validateBundle } from "../src/index.ts";
import { enc, SKILL_MD } from "./helpers.ts";

const summary: api.SkillSummary = {
  id: "@jane-doe/pdf-tools",
  namespace: "jane-doe",
  name: "pdf-tools",
  description: "PDF things",
  author: { handle: "jane-doe", email: "jane.doe@example.com" },
  visibility: "people",
  access: "owner",
  latest_version: 3,
  updated_at: "2026-12-07T00:00:00.000Z",
  install_count: 12,
};

describe("api schemas", () => {
  it("exposes the client enum", () => {
    expect(api.CLIENTS).toEqual(["claude-code", "codex", "opencode", "pi", "chatgpt", "other"]);
    expect(api.ClientSchema.safeParse("cursor").success).toBe(false);
  });

  it("parses summaries and rejects malformed ids", () => {
    expect(api.SkillSummarySchema.parse(summary)).toEqual(summary);
    expect(api.SkillSummarySchema.safeParse({ ...summary, id: "jane/pdf" }).success).toBe(false);
  });

  it("coerces query strings", () => {
    expect(api.SearchSkillsQuerySchema.parse({ q: "pdf", scope: "mine", limit: "20" })).toEqual({ q: "pdf", scope: "mine", limit: 20 });
    expect(api.SearchSkillsQuerySchema.safeParse({ scope: "everything" }).success).toBe(false);
    expect(api.GetSkillQuerySchema.parse({ version: "2" })).toEqual({ version: 2 });
  });

  it("parses union responses and narrows with guards", () => {
    const conf = { confirmation_required: { confirmation_id: "c1", url: "https://x/confirm/t", message: "Confirm" } };
    const parsed = api.DeleteSkillResponseSchema.parse(conf);
    expect(api.isConfirmationRequired(parsed)).toBe(true);
    const findings = api.FinalizeUploadResponseSchema.parse({
      findings: [{ id: "abc123abc123", rule: "github-token", path: "a.md", line: 1, preview: "ghp_…", severity: "high" }],
    });
    expect(api.isPublishFindings(findings)).toBe(true);
    expect(api.isErrorBody(api.ErrorBodySchema.parse({ error: { code: "not_found", message: "nope" } }))).toBe(true);
  });

  it("validates request bodies", () => {
    expect(api.ShareRequestSchema.safeParse({ emails: ["not-an-email"] }).success).toBe(false);
    expect(api.TransferRequestSchema.parse({ to_email: "bob@example.com" })).toEqual({ to_email: "bob@example.com" });
    expect(api.RecordInstallRequestSchema.safeParse({ id: "@a/b", version: 1, client: "codex" }).success).toBe(true);
    expect(api.CheckUpdatesRequestSchema.safeParse({ installed: [{ id: "@a/b", version: 0 }] }).success).toBe(false);
    expect(api.InlineFileSchema.safeParse({ path: "a", content: "x", content_base64: "eA==" }).success).toBe(false);
    expect(api.InlineFileSchema.safeParse({ path: "a", content: "x" }).success).toBe(true);
  });

  it("accepts core validation output on the wire", async () => {
    const r = await validateBundle(await packBundle([{ path: "SKILL.md", data: enc.encode(SKILL_MD) }]));
    expect(api.DownloadResponseSchema.parse({
      id: "@a/demo-skill",
      url: "https://x/b/dl/t",
      sha256: r.sha256,
      version: 1,
      manifest: r.manifest,
      flags: api.toApiFlags({ ...r.flags, allowedTools: "Read" }),
    }).flags).toEqual({ executables: [], allowed_tools: "Read" });
    expect(api.ValidationFailedDetailsSchema.parse({ errors: r.errors, warnings: r.warnings })).toBeTruthy();
  });
});

describe("api schemas match what the Worker returns", () => {
  const transfer: api.Transfer = {
    id: "t1",
    skill_id: "@jane-doe/pdf-tools",
    from: { handle: "jane-doe", email: "jane.doe@example.com", display_name: null },
    to_email: "bob@example.com",
    status: "awaiting_recipient",
    direction: "outgoing",
    created_at: "2026-12-07T00:00:00.000Z",
    updated_at: "2026-12-07T00:00:00.000Z",
    expires_at: "2026-12-14T00:00:00.000Z",
  };

  it("accepts the cancelled result on share, transfer and delete", () => {
    const cancelled = { cancelled: true, message: "Cancelled: nothing was changed." };
    for (const schema of [api.ShareResponseSchema, api.TransferResponseSchema, api.DeleteSkillResponseSchema]) {
      expect(schema.parse(cancelled)).toEqual(cancelled);
    }
    expect(api.isCancelled(cancelled)).toBe(true);
    expect(api.isCancelled({ cancelled: false })).toBe(false);
  });

  it("keeps the extra share, delete and transfer fields", () => {
    const share = api.ShareResponseSchema.parse({
      skill: summary,
      visibility: "people",
      grants: ["bob@example.com"],
      added: ["bob@example.com"],
      invited: [],
      invite_status: { "bob@example.com": "already_member" },
      effect: "Visible to you and 1 person: bob@example.com.",
    });
    expect(share).toMatchObject({ invite_status: { "bob@example.com": "already_member" }, added: ["bob@example.com"] });
    expect(
      api.DeleteSkillResponseSchema.parse({ deleted: true, id: summary.id, message: "Deleted.", cancelled_transfers: ["t1"] }),
    ).toMatchObject({ cancelled_transfers: ["t1"] });
    expect(api.TransferResponseSchema.parse({ transfer, message: "Waiting", notification_status: "sent" })).toMatchObject({
      notification_status: "sent",
    });
    expect(api.CancelTransferResponseSchema.parse({ transfer: { ...transfer, status: "cancelled" }, message: "Cancelled." })).toBeTruthy();
  });

  it("describes check_updates' unavailable list, publish messages, finalize id and nullable latest_version", () => {
    expect(
      api.CheckUpdatesResponseSchema.parse({ updates: [], unavailable: [{ id: "@a/b", status: "unavailable" }] }).unavailable,
    ).toEqual([{ id: "@a/b", status: "unavailable" }]);
    expect(api.CheckUpdatesResponseSchema.safeParse({ updates: [], unavailable: [{ id: "@a/b", status: "gone" }] }).success).toBe(false);
    const version = { version: 1, sha256: "a".repeat(64), size_bytes: 1, file_count: 1, changelog: null, created_at: summary.updated_at };
    expect(api.PublishSuccessSchema.parse({ skill: summary, version, message: "published as private" }).message).toBe("published as private");
    expect(api.FinalizeUploadRequestSchema.parse({ id: "@jane-doe/pdf-tools" }).id).toBe("@jane-doe/pdf-tools");
    expect(api.FinalizeUploadRequestSchema.safeParse({ id: "pdf-tools" }).success).toBe(false);
    expect(api.SkillSummarySchema.parse({ ...summary, latest_version: null }).latest_version).toBeNull();
  });

  it("describes the MCP skill list: listed on summaries, set-listed request/response, MCP users in stats", () => {
    expect(api.SkillSummarySchema.parse({ ...summary, listed: true }).listed).toBe(true);
    expect(api.SkillSummarySchema.safeParse({ ...summary, listed: "yes" }).success).toBe(false);
    expect(api.SetSkillListedRequestSchema.parse({ listed: false })).toEqual({ listed: false });
    expect(api.SetSkillListedRequestSchema.safeParse({}).success).toBe(false);
    const listed = { id: summary.id, listed: true, listed_by_default: false, effect: "Added." };
    expect(api.SetSkillListedResponseSchema.parse(listed)).toEqual(listed);
    const stats = { id: summary.id, total_installs: 0, by_version: [], by_client: [] };
    expect(api.SkillStatsSchema.parse(stats)).toEqual(stats);
    const withMcp = { ...stats, mcp_users: 2, mcp_users_by_version: [{ version: 2, users: 1 }, { version: 1, users: 2 }] };
    expect(api.SkillStatsSchema.parse(withMcp)).toEqual(withMcp);
    expect(api.SkillStatsSchema.safeParse({ ...stats, mcp_users: -1 }).success).toBe(false);
  });

  it("uses the 64-character handle limit in ids and path params", () => {
    const h64 = "h".repeat(64);
    expect(api.SkillIdSchema.safeParse(`@${h64}/x`).success).toBe(true);
    expect(api.SkillIdSchema.safeParse(`@${h64}h/x`).success).toBe(false);
    expect(api.SkillPathParamsSchema.safeParse({ ns: h64, name: "x" }).success).toBe(true);
    expect(api.SkillPathParamsSchema.safeParse({ ns: `${h64}h`, name: "x" }).success).toBe(false);
  });
});
