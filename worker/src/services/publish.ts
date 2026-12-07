import {
	BundleError,
	decodeInlineFiles,
	formatSkillId,
	parseExtraSecretPatterns,
	sha256Hex,
	validateBundle,
	validateFiles,
	type BundleValidationResult,
	type ExtraSecretPattern,
} from "@skillshare/core";
import type {
	ConfirmationRequired,
	CreateUploadRequest,
	CreateUploadResponse,
	InlineFile,
	PublishFindings,
	PublishSuccess,
	ValidationIssue,
	Visibility,
} from "@skillshare/core/api";
import { auditStatement } from "../audit.ts";
import type { AppContext } from "../context.ts";
import { all, batch, first, newId, nowIso, stmt, type SkillRow } from "../db.ts";
import { AppError } from "../errors.ts";
import type { ConfirmOutcome } from "../mcp/elicit.ts";
import {
	deleteUploadSlot,
	isUploadId,
	issueUploadUrl,
	MAX_UPLOAD_BYTES,
	readBodyCapped,
	readUploadSlot,
	stagedBundleKey,
	bundleKey,
	UPLOAD_FINALIZE_TTL_SECONDS,
	TOKEN_TTL_SECONDS,
	verifyBundleToken,
	writeUploadSlot,
} from "./bundles.ts";
import { requireConfirmation } from "./confirmations.ts";
import { loadOwnedSkill, loadVisibleSkill } from "./skill-access.ts";
import { skillIdOf, summarize, versionInfo } from "./skills.ts";

/**
 * Publishing (docs/SPEC.md §6, §9.1 `publish_skill`, §9.2 uploads).
 *
 * Two ways in, one path out:
 * - inline files (MCP `publish_skill` with `files`, ≤ 256 KiB decoded) are
 *   packed deterministically by `validateFiles`;
 * - upload slots (`beginUpload` → PUT `/b/ul/<token>` → `finalizeUpload`)
 *   carry a client-made .tar.gz, validated with `validateBundle`.
 * Both end in `publishValidated`, so the stored result for the same files is
 * identical apart from the tar bytes themselves.
 *
 * Name rule: the frontmatter `name` is the skill name. The target is, in order:
 * the skill given by `id` (must be owned by the caller); a live skill named
 * `name` that the caller owns (their own namespace first; if they own several
 * in other namespaces after transfers, `id` is required); otherwise a new
 * skill `@<caller handle>/<name>`. If `@<caller handle>/<name>` belongs to
 * someone else (it was transferred away), publishing is `forbidden`. A
 * soft-deleted skill of the caller's at that id is revived as private with its
 * old grants dropped, and versions continue from its last number. The delete
 * removed the old versions' bundles, so their version rows are dropped too
 * (the audit log keeps the history): a revived skill lists only versions that
 * can actually be downloaded.
 *
 * Visibility: new skills are `private` unless `visibility` says `people`.
 * `company` is never applied at publish time; the skill is published private
 * and the response tells the caller to use `share_skill`, which runs the
 * "share.company" confirmation. On existing skills `visibility` is ignored.
 *
 * Secret findings block the publish and come back as `{findings}`. To publish
 * anyway the caller passes `acknowledge_findings` with every finding id and
 * gets through `requireConfirmation("publish.ack_findings")`, whose payload is
 * the skill id, the bundle sha256 and the sorted finding ids.
 */

export const MAX_INLINE_BYTES = 256 * 1024;

export interface PublishOptions {
	/** Existing skill to publish a version of (`@ns/name`); needed only to disambiguate. */
	id?: string;
	changelog?: string;
	/** Applied only when the skill is created. `company` is never applied here (see above). */
	visibility?: Visibility;
	acknowledge_findings?: string[];
	confirmation_id?: string;
	/** MCP elicitation, when the client supports it. */
	elicit?: (message: string) => Promise<ConfirmOutcome>;
}

/** `PublishSuccess` from @skillshare/core/api (its optional `message` carries notes such as "published as private"). */
export type PublishSuccessResult = PublishSuccess;
export type PublishResult = PublishSuccessResult | PublishFindings | ConfirmationRequired;

function extraPatterns(env: Env): ExtraSecretPattern[] {
	try {
		return parseExtraSecretPatterns(env.EXTRA_SECRET_PATTERNS);
	} catch (error) {
		// Fail closed: never publish without the company's own patterns.
		console.error("EXTRA_SECRET_PATTERNS is invalid", error);
		throw new AppError("internal", "The server's secret-scanning configuration (EXTRA_SECRET_PATTERNS) is invalid; ask an admin to fix it");
	}
}

function validationFailed(errors: ValidationIssue[], warnings: ValidationIssue[], extra: Record<string, unknown> = {}): AppError {
	const summary = errors
		.slice(0, 5)
		.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
		.join("; ");
	return new AppError("validation_failed", `The skill is not valid: ${summary}${errors.length > 5 ? ` (and ${errors.length - 5} more)` : ""}`, {
		details: { errors, warnings, ...extra },
	});
}

// ---------------------------------------------------------------------------
// Inline publish

export async function publishInline(ctx: AppContext, input: PublishOptions & { files: InlineFile[] }): Promise<PublishResult> {
	if (input.files.length === 0) throw new AppError("invalid_request", "files is empty");
	let decoded;
	try {
		decoded = decodeInlineFiles(input.files);
	} catch (error) {
		if (error instanceof BundleError) throw validationFailed(error.issues, []);
		throw error;
	}
	const total = decoded.reduce((sum, file) => sum + file.data.byteLength, 0);
	if (total > MAX_INLINE_BYTES) {
		throw new AppError(
			"payload_too_large",
			`Inline files total ${total} bytes; the limit is ${MAX_INLINE_BYTES}. Use publish_skill with begin_upload instead.`,
		);
	}
	const validation = await validateFiles(decoded, { extraPatterns: extraPatterns(ctx.env) });
	return publishValidated(ctx, validation.bundle, validation, "inline", input);
}

// ---------------------------------------------------------------------------
// Upload slots

export async function beginUpload(ctx: AppContext, input: CreateUploadRequest = {}): Promise<CreateUploadResponse> {
	if (input.size_bytes !== undefined && input.size_bytes > MAX_UPLOAD_BYTES) {
		throw new AppError("payload_too_large", `Bundles are limited to ${MAX_UPLOAD_BYTES} bytes compressed`);
	}
	const uploadId = newId();
	const now = Date.now();
	await writeUploadSlot(ctx.env, uploadId, {
		user_id: ctx.user.id,
		created_at: new Date(now).toISOString(),
		upload_expires_at: new Date(now + TOKEN_TTL_SECONDS * 1000).toISOString(),
		finalize_expires_at: new Date(now + UPLOAD_FINALIZE_TTL_SECONDS * 1000).toISOString(),
		...(input.size_bytes !== undefined ? { size_bytes: input.size_bytes } : {}),
		...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
	});
	const { url, expires_at } = await issueUploadUrl(ctx.env, { origin: ctx.origin, userId: ctx.user.id, uploadId });
	return { upload_id: uploadId, url, expires_at, max_bytes: MAX_UPLOAD_BYTES };
}

/**
 * PUT /b/ul/<token>: stores the body as the slot's staged bundle. Not
 * bearer-authenticated; the signed token is the credential. Single-use: the
 * staged object is created with an "only if absent" condition.
 */
export async function receiveUpload(env: Env, token: string, request: Request): Promise<{ ok: true; upload_id: string; size_bytes: number; sha256: string }> {
	const claims = await verifyBundleToken(env, token, "ul");
	const slot = await readUploadSlot(env, claims.id);
	if (!slot || slot.user_id !== claims.u) throw new AppError("forbidden", "This upload URL is no longer valid");
	const bytes = await readBodyCapped(request, MAX_UPLOAD_BYTES);
	if (bytes.byteLength === 0) throw new AppError("invalid_request", "The request body is empty; PUT the .tar.gz bytes");
	if (slot.size_bytes !== undefined && bytes.byteLength !== slot.size_bytes) {
		throw new AppError("invalid_request", `Expected ${slot.size_bytes} bytes, got ${bytes.byteLength}`);
	}
	const sha256 = await sha256Hex(bytes);
	if (slot.sha256 !== undefined && sha256 !== slot.sha256) throw new AppError("invalid_request", "The body does not match the sha256 given when the upload was created");
	const stored = await env.BUNDLES.put(stagedBundleKey(claims.id), bytes, {
		onlyIf: { etagDoesNotMatch: "*" },
		httpMetadata: { contentType: "application/gzip" },
		customMetadata: { user_id: claims.u, sha256 },
	});
	if (!stored) throw new AppError("conflict", "This upload URL has already been used; start a new upload");
	// A finalize that raced us may have removed the slot; don't leave an orphan behind.
	if (!(await readUploadSlot(env, claims.id))) {
		await env.BUNDLES.delete(stagedBundleKey(claims.id));
		throw new AppError("forbidden", "This upload URL is no longer valid");
	}
	return { ok: true, upload_id: claims.id, size_bytes: bytes.byteLength, sha256 };
}

export async function finalizeUpload(ctx: AppContext, input: PublishOptions & { upload_id: string }): Promise<PublishResult> {
	const uploadId = input.upload_id;
	const slot = isUploadId(uploadId) ? await readUploadSlot(ctx.env, uploadId) : null;
	if (!slot || slot.user_id !== ctx.user.id) throw new AppError("not_found", "No such upload");
	if (Date.parse(slot.finalize_expires_at) <= Date.now()) {
		await deleteUploadSlot(ctx.env, uploadId);
		throw new AppError("gone", "This upload has expired; start a new one");
	}
	const object = await ctx.env.BUNDLES.get(stagedBundleKey(uploadId));
	if (!object) throw new AppError("conflict", "Nothing has been uploaded yet: PUT the .tar.gz to the upload URL first");
	const bytes = new Uint8Array(await object.arrayBuffer());
	const validation = await validateBundle(bytes, { extraPatterns: extraPatterns(ctx.env) });
	try {
		const result = await publishValidated(ctx, bytes, validation, "upload", input);
		if ("skill" in result) await deleteUploadSlot(ctx.env, uploadId);
		return result;
	} catch (error) {
		// Invalid bytes can never become valid: free the slot. Other failures (forbidden, conflict) keep it for a retry.
		if (error instanceof AppError && error.code === "validation_failed") await deleteUploadSlot(ctx.env, uploadId);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Shared publish path

type Target = { kind: "new"; namespace: string; name: string } | { kind: "existing"; row: SkillRow } | { kind: "revive"; row: SkillRow };

async function resolveTarget(ctx: AppContext, name: string, id: string | undefined): Promise<Target> {
	if (id) {
		const row = await loadOwnedSkill(ctx, id);
		if (row.name !== name) {
			throw validationFailed(
				[{ code: "name_mismatch", message: `SKILL.md name is "${name}" but you are publishing to ${skillIdOf(row)}`, path: "SKILL.md#name" }],
				[],
			);
		}
		return { kind: "existing", row };
	}

	// Live skills with this name that the caller owns (own namespace first).
	const owned = await all<Pick<SkillRow, "namespace_handle" | "name">>(
		ctx.db,
		"SELECT namespace_handle, name FROM skills WHERE owner_id = ? AND name = ? AND deleted_at IS NULL ORDER BY namespace_handle = ? DESC",
		ctx.user.id,
		name,
		ctx.user.handle,
	);
	const preferred = owned.find((row) => row.namespace_handle === ctx.user.handle) ?? (owned.length === 1 ? owned[0] : undefined);
	if (preferred) return { kind: "existing", row: await loadOwnedSkill(ctx, skillIdOf(preferred)) };
	if (owned.length > 1) {
		throw new AppError("invalid_request", `You own several skills named "${name}": ${owned.map(skillIdOf).join(", ")}. Pass id to choose one.`);
	}

	// Nothing owned: the skill goes to @<handle>/<name>, unless that id is taken.
	const fullId = formatSkillId(ctx.user.handle, name);
	const taken = await first<Pick<SkillRow, "id" | "owner_id" | "deleted_at">>(
		ctx.db,
		"SELECT id, owner_id, deleted_at FROM skills WHERE namespace_handle = ? AND name = ?",
		ctx.user.handle,
		name,
	);
	if (!taken) return { kind: "new", namespace: ctx.user.handle, name };
	if (taken.owner_id !== ctx.user.id) {
		// Transferred away from the caller (ids keep the original namespace).
		throw new AppError("forbidden", `${fullId} belongs to someone else; you can only publish new versions of skills you own`);
	}
	const row = await first<SkillRow>(ctx.db, "SELECT * FROM skills WHERE id = ? AND owner_id = ? AND deleted_at IS NOT NULL", taken.id, ctx.user.id);
	if (!row) throw new AppError("conflict", `${fullId} changed while publishing; retry`);
	return { kind: "revive", row };
}

async function publishValidated(
	ctx: AppContext,
	bytes: Uint8Array,
	validation: BundleValidationResult,
	source: "inline" | "upload",
	options: PublishOptions,
): Promise<PublishResult> {
	if (validation.errors.length > 0 || !validation.skill) {
		const errors = validation.errors.length > 0 ? validation.errors : [{ code: "frontmatter_invalid", message: "SKILL.md has no valid name and description", path: "SKILL.md" }];
		throw validationFailed(errors, validation.warnings, validation.findings.length ? { findings: validation.findings } : {});
	}
	const name = validation.skill.name;
	const target = await resolveTarget(ctx, name, options.id);
	const skillId = target.kind === "new" ? formatSkillId(target.namespace, target.name) : skillIdOf(target.row);

	let acknowledgedIds: string[] = [];
	if (validation.findings.length > 0) {
		const ids = [...new Set(validation.findings.map((finding) => finding.id))].sort();
		const acknowledged = new Set(options.acknowledge_findings ?? []);
		const missing = ids.filter((findingId) => !acknowledged.has(findingId));
		const blocked: PublishFindings = {
			findings: validation.findings,
			...(validation.suppressed.length ? { suppressed: validation.suppressed } : {}),
			...(validation.warnings.length ? { warnings: validation.warnings } : {}),
		};
		if (missing.length > 0) {
			return {
				...blocked,
				message:
					`Publishing ${skillId} is blocked: the secret scan found ${ids.length} possible secret(s). Remove them (or mark a false positive with a ` +
					"`skillshare:allow-secret` comment on that line) and publish again, or, only if the user explicitly agrees they are not secrets, " +
					"re-publish with acknowledge_findings set to every finding id (this asks the user to confirm).",
			};
		}
		const list = validation.findings.map((finding) => `${finding.rule} in ${finding.path}:${finding.line}`).join(", ");
		const confirmation = await requireConfirmation(ctx, {
			action: "publish.ack_findings",
			message: `Publish ${skillId} even though the secret scan flagged ${ids.length} possible secret(s): ${list}? Everyone the skill is shared with will be able to read these files.`,
			payload: { skill: skillId, sha256: validation.sha256, finding_ids: ids },
			...(options.confirmation_id ? { confirmationId: options.confirmation_id } : {}),
			...(options.elicit ? { elicit: options.elicit } : {}),
		});
		if (confirmation.status === "declined") return { ...blocked, message: "Publishing was cancelled; nothing was published." };
		if (confirmation.status === "required") return { confirmation_required: confirmation.confirmation_required };
		acknowledgedIds = ids;
	}

	return storeVersion(ctx, { bytes, validation, target, skillId, source, options, acknowledgedIds });
}

async function storeVersion(
	ctx: AppContext,
	input: {
		bytes: Uint8Array;
		validation: BundleValidationResult;
		target: Target;
		skillId: string;
		source: "inline" | "upload";
		options: PublishOptions;
		acknowledgedIds: string[];
	},
): Promise<PublishSuccessResult> {
	const { validation, target, skillId, options } = input;
	const skill = validation.skill!;
	const now = nowIso();
	const creating = target.kind !== "existing";
	const rowId = target.kind === "new" ? newId() : target.row.id;
	const previous = target.kind === "new" ? 0 : (target.row.latest_version ?? 0);
	const version = previous + 1;
	const visibility: Visibility = creating && options.visibility === "people" ? "people" : creating ? "private" : (target as { row: SkillRow }).row.visibility;
	const r2Key = bundleKey(rowId, version, validation.sha256);

	// R2 first (not transactional), then every D1 write in one batch; undo R2 if D1 fails.
	await ctx.env.BUNDLES.put(r2Key, input.bytes, {
		sha256: validation.sha256,
		httpMetadata: { contentType: "application/gzip" },
		customMetadata: { skill_id: rowId, version: String(version) },
	});

	const statements: D1PreparedStatement[] = [];
	if (target.kind === "new") {
		statements.push(
			stmt(
				ctx.db,
				"INSERT INTO skills (id, owner_id, name, namespace_handle, description, visibility, latest_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
				rowId,
				ctx.user.id,
				target.name,
				target.namespace,
				skill.description,
				visibility,
				now,
				now,
			),
		);
	}
	// The version insert re-checks ownership, liveness and the expected previous
	// version inside the transaction: if anything changed concurrently the
	// version becomes 0, the CHECK (version >= 1) fails and the batch rolls back.
	statements.push(
		stmt(
			ctx.db,
			`INSERT INTO skill_versions (skill_id, version, sha256, size_bytes, file_count, manifest_json, frontmatter_json, r2_key, changelog, published_by, created_at)
       SELECT s.id,
              CASE WHEN s.owner_id = ? AND COALESCE(s.latest_version, 0) = ? AND (s.deleted_at IS NULL) = ? THEN ? ELSE 0 END,
              ?, ?, ?, ?, ?, ?, ?, ?, ?
       FROM skills s WHERE s.id = ?`,
			ctx.user.id,
			previous,
			target.kind === "revive" ? 0 : 1,
			version,
			validation.sha256,
			validation.sizeBytes,
			validation.fileCount,
			JSON.stringify(validation.manifest),
			JSON.stringify(skill.frontmatter),
			r2Key,
			options.changelog?.trim() ? options.changelog.trim() : null,
			ctx.user.id,
			now,
			rowId,
		),
	);
	let orphanedKeys: string[] = [];
	if (target.kind === "revive") {
		orphanedKeys = (await all<{ r2_key: string }>(ctx.db, "SELECT r2_key FROM skill_versions WHERE skill_id = ? AND version < ?", rowId, version)).map(
			(row) => row.r2_key,
		);
		statements.push(
			stmt(ctx.db, "DELETE FROM grants WHERE skill_id = ?", rowId),
			// Versions from before the delete: their bundles are gone (removed by the delete).
			stmt(ctx.db, "DELETE FROM skill_versions WHERE skill_id = ? AND version < ?", rowId, version),
			stmt(
				ctx.db,
				"UPDATE skills SET deleted_at = NULL, visibility = ?, latest_version = ?, description = ?, updated_at = ? WHERE id = ?",
				visibility,
				version,
				skill.description,
				now,
				rowId,
			),
		);
	} else {
		statements.push(stmt(ctx.db, "UPDATE skills SET latest_version = ?, description = ?, updated_at = ? WHERE id = ?", version, skill.description, now, rowId));
	}
	statements.push(
		auditStatement(ctx, creating ? "skill.published" : "skill.version_published", {
			skillId: rowId,
			detail: {
				id: skillId,
				version,
				sha256: validation.sha256,
				size_bytes: validation.sizeBytes,
				file_count: validation.fileCount,
				source: input.source,
				...(creating ? { visibility, revived: target.kind === "revive" } : {}),
			},
		}),
	);
	if (input.acknowledgedIds.length > 0) {
		statements.push(
			auditStatement(ctx, "skill.secret_findings_acknowledged", {
				skillId: rowId,
				detail: {
					id: skillId,
					version,
					findings: validation.findings.map((finding) => ({ id: finding.id, rule: finding.rule, path: finding.path, line: finding.line })),
				},
			}),
		);
	}
	if (validation.suppressed.length > 0) {
		statements.push(
			auditStatement(ctx, "skill.secret_suppressed", {
				skillId: rowId,
				detail: {
					id: skillId,
					version,
					suppressed: validation.suppressed.map((finding) => ({ id: finding.id, rule: finding.rule, path: finding.path, line: finding.line })),
				},
			}),
		);
	}

	try {
		await batch(ctx.db, statements);
	} catch (error) {
		await cleanupBundle(ctx, r2Key);
		if (error instanceof Error && /constraint failed/i.test(error.message)) {
			throw new AppError("conflict", `${skillId} changed while publishing (a concurrent publish, transfer or delete); retry`, { cause: error });
		}
		throw error;
	}

	// Normally already removed by the delete; this catches a delete whose R2 cleanup failed.
	if (orphanedKeys.length > 0) {
		await ctx.env.BUNDLES.delete(orphanedKeys).catch((error: unknown) => console.error("R2 cleanup of revived skill failed", error));
	}

	const row = await loadVisibleSkill(ctx, skillId);
	const result: PublishSuccessResult = {
		skill: await summarize(ctx, row),
		version: await versionInfo(ctx, rowId, version),
		...(validation.warnings.length ? { warnings: validation.warnings } : {}),
	};
	const notes: string[] = [];
	if (creating && options.visibility === "company") {
		notes.push(
			`${skillId} was published as private. To share it with the whole company, use share_skill with visibility "company" ` +
				`(CLI: skillshare share ${skillId} --visibility company); the user confirms that step.`,
		);
	} else if (!creating && options.visibility && options.visibility !== row.visibility) {
		notes.push(`visibility is only applied when a skill is created; ${skillId} stays ${row.visibility}. Use share_skill (CLI: skillshare share) to change it.`);
	}
	if (notes.length) result.message = notes.join(" ");
	return result;
}

/** Removes a bundle written for a publish whose D1 batch failed, unless a committed version references it. */
async function cleanupBundle(ctx: AppContext, r2Key: string): Promise<void> {
	try {
		const referenced = await first(ctx.db, "SELECT 1 AS ok FROM skill_versions WHERE r2_key = ?", r2Key);
		if (!referenced) await ctx.env.BUNDLES.delete(r2Key);
	} catch (error) {
		console.error("Failed to clean up bundle after a failed publish", r2Key, error);
	}
}
