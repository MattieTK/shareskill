/** Skill names, handles, emails and `@handle/skill-name` IDs. */
import { codePointLength } from "./util/bytes.ts";

export const SKILL_NAME_MAX_LENGTH = 64;
/**
 * Longest handle. The single limit for every component: the D1 column CHECK
 * (`length(handle) BETWEEN 1 AND 64`), the Worker's handle allocation and the
 * API schemas all use it.
 */
export const HANDLE_MAX_LENGTH = 64;
/**
 * Longest base handle derived from an email (`handleFromEmail`), leaving room
 * for a collision suffix (`-2`, `-3`, …) within `HANDLE_MAX_LENGTH`.
 */
export const HANDLE_BASE_MAX_LENGTH = 48;

export interface NameIssue {
  code: string;
  message: string;
}

/**
 * Checks a skill name against the Agent Skills `name` rules (also used for
 * the `name` part of skill IDs): 1–64 chars of lowercase ASCII `[a-z0-9-]`,
 * no leading/trailing hyphen, no `--`. Returns all problems found.
 */
export function checkSkillName(name: string): NameIssue[] {
  const issues: NameIssue[] = [];
  const length = codePointLength(name);
  if (length < 1 || length > SKILL_NAME_MAX_LENGTH) {
    issues.push({
      code: "name_length",
      message: `name must be 1-${SKILL_NAME_MAX_LENGTH} characters (got ${length})`,
    });
  }
  if (name.length > 0 && !/^[a-z0-9-]+$/.test(name)) {
    issues.push({
      code: "name_charset",
      message: "name may only contain lowercase letters a-z, digits 0-9 and hyphens",
    });
  }
  if (name.startsWith("-") || name.endsWith("-")) {
    issues.push({ code: "name_hyphen_edge", message: "name must not start or end with a hyphen" });
  }
  if (name.includes("--")) {
    issues.push({ code: "name_consecutive_hyphens", message: "name must not contain consecutive hyphens (--)" });
  }
  return issues;
}

export function isValidSkillName(name: string): boolean {
  return checkSkillName(name).length === 0;
}

/** Handles are `[a-z0-9-]`, 1–64 chars (derived from email local parts, see `handleFromEmail`). */
export function isValidHandle(handle: string): boolean {
  return handle.length >= 1 && handle.length <= HANDLE_MAX_LENGTH && /^[a-z0-9-]+$/.test(handle);
}

/** Lowercases and trims an email address. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Returns the domain part of a (normalized) email, or null if it has no `@`. */
export function emailDomain(email: string): string | null {
  const at = normalizeEmail(email).lastIndexOf("@");
  return at > 0 ? normalizeEmail(email).slice(at + 1) : null;
}

/**
 * Base handle for an email (SPEC §4): the local part, lowercased, with every
 * character outside `[a-z0-9-]` replaced by `-`. Collision suffixes are added
 * by the caller with `handleWithSuffix`.
 */
export function handleFromEmail(email: string): string {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf("@");
  const local = at >= 0 ? normalized.slice(0, at) : normalized;
  const handle = local.replace(/[^a-z0-9-]/g, "-").slice(0, HANDLE_BASE_MAX_LENGTH);
  return handle || "user";
}

/** `handleWithSuffix("jane-doe", 2)` → `"jane-doe-2"`; n ≤ 1 returns the base unchanged. */
export function handleWithSuffix(base: string, n: number): string {
  return n <= 1 ? base : `${base}-${n}`;
}

export interface SkillId {
  namespace: string;
  name: string;
}

/**
 * Parses `@ns/name` (the leading `@` is optional, so `ns/name` is accepted
 * too). Returns null if the ID is malformed or either part is invalid.
 */
export function parseSkillId(id: string): SkillId | null {
  const m = /^@?([^/@\s]+)\/([^/\s]+)$/.exec(id.trim());
  if (!m) return null;
  const namespace = m[1]!;
  const name = m[2]!;
  if (!isValidHandle(namespace) || !isValidSkillName(name)) return null;
  return { namespace, name };
}

/** Formats `@ns/name`. A leading `@` on `namespace` is tolerated. */
export function formatSkillId(namespace: string, name: string): string {
  return `@${namespace.replace(/^@/, "")}/${name}`;
}
