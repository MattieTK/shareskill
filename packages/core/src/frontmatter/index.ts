/**
 * SKILL.md parsing and frontmatter validation per the Agent Skills
 * specification (https://agentskills.io/specification) and SPEC §7.
 */
import { checkSkillName } from "../ids.ts";
import type { ValidationIssue, ValidationReport } from "../types.ts";
import { codePointLength } from "../util/bytes.ts";
import { parseYaml, YamlError } from "./yaml.ts";

export { parseYaml, resolvePlainScalar, YamlError, type YamlParseResult, type YamlWarning } from "./yaml.ts";

export const DESCRIPTION_MAX_LENGTH = 1024;
export const COMPATIBILITY_MAX_LENGTH = 500;
/** The spec recommends keeping SKILL.md under this many lines. */
export const SKILL_MD_RECOMMENDED_MAX_LINES = 500;

/** Top-level frontmatter keys defined by the Agent Skills spec. */
export const KNOWN_FRONTMATTER_KEYS: readonly string[] = [
  "name",
  "description",
  "license",
  "compatibility",
  "metadata",
  "allowed-tools",
];

export type Frontmatter = Record<string, unknown>;

export interface ParsedSkillMd {
  /** Parsed frontmatter mapping, or null if missing / unparseable / not a mapping. */
  frontmatter: Frontmatter | null;
  /** Markdown after the closing `---` line. */
  body: string;
  /** Raw YAML source between the `---` delimiters ("" if there is none). */
  raw: string;
  /** Structural and YAML errors (path "" ). */
  errors: ValidationIssue[];
  /** YAML leniency warnings (e.g. unquoted `: ` inside a value). */
  warnings: ValidationIssue[];
}

/**
 * Splits SKILL.md into YAML frontmatter and body and parses the YAML. Never
 * throws: YAML problems are returned as `errors` (`yaml_parse_error`,
 * `frontmatter_missing`, `frontmatter_unterminated`, `frontmatter_not_mapping`).
 */
export function parseSkillMd(text: string): ParsedSkillMd {
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const lines = src.split("\n");
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (lines[0]?.trimEnd() !== "---") {
    errors.push({
      code: "frontmatter_missing",
      message: "SKILL.md must start with YAML frontmatter delimited by '---' lines",
      path: "",
    });
    return { frontmatter: null, body: src, raw: "", errors, warnings };
  }
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]!.trimEnd();
    if (l === "---" || l === "...") {
      close = i;
      break;
    }
  }
  if (close < 0) {
    errors.push({
      code: "frontmatter_unterminated",
      message: "SKILL.md frontmatter is not closed with a '---' line",
      path: "",
    });
    return { frontmatter: null, body: "", raw: lines.slice(1).join("\n"), errors, warnings };
  }
  const raw = lines.slice(1, close).join("\n");
  const body = lines.slice(close + 1).join("\n");

  let value: unknown;
  try {
    const parsed = parseYaml(raw);
    value = parsed.value;
    for (const w of parsed.warnings) {
      warnings.push({ code: "yaml_lenient", message: `SKILL.md line ${w.line + 1}: ${w.message}`, path: "" });
    }
  } catch (err) {
    const message =
      err instanceof YamlError
        ? `Invalid YAML frontmatter at SKILL.md line ${err.line + 1}: ${err.message.replace(/^line \d+: /, "")}`
        : `Invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`;
    errors.push({ code: "yaml_parse_error", message, path: "" });
    return { frontmatter: null, body, raw, errors, warnings };
  }
  if (value === null || value === undefined) {
    return { frontmatter: {}, body, raw, errors, warnings };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    errors.push({
      code: "frontmatter_not_mapping",
      message: "SKILL.md frontmatter must be a YAML mapping (key: value pairs)",
      path: "",
    });
    return { frontmatter: null, body, raw, errors, warnings };
  }
  return { frontmatter: value as Frontmatter, body, raw, errors, warnings };
}

export interface ValidateFrontmatterOptions {
  /** The directory / bundle / registry name the `name` field must equal. */
  expectedName?: string;
}

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "list";
  return typeof v === "object" ? "mapping" : typeof v;
}

function isMapping(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validates parsed frontmatter against the Agent Skills spec. Issue paths are
 * frontmatter key paths (`name`, `metadata.version`, …).
 */
export function validateFrontmatter(fm: unknown, opts: ValidateFrontmatterOptions = {}): ValidationReport {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const err = (code: string, message: string, path: string) => errors.push({ code, message, path });
  const warn = (code: string, message: string, path: string) => warnings.push({ code, message, path });

  if (!isMapping(fm)) {
    err("frontmatter_not_mapping", "frontmatter must be a YAML mapping", "");
    return { errors, warnings };
  }

  // name
  const name = fm.name;
  if (name === undefined || name === null) {
    err("name_missing", "name is required", "name");
  } else if (typeof name !== "string") {
    err("name_type", `name must be a string (got ${typeName(name)})`, "name");
  } else {
    for (const issue of checkSkillName(name)) err(issue.code, issue.message, "name");
    if (opts.expectedName !== undefined && name !== opts.expectedName) {
      err(
        "name_mismatch",
        `name "${name}" must match the skill's directory/bundle name "${opts.expectedName}"`,
        "name",
      );
    }
    if (/anthropic|claude/.test(name)) {
      warn(
        "name_reserved_word",
        'name contains "anthropic" or "claude", which some clients (e.g. the Claude API) reject',
        "name",
      );
    }
  }

  // description
  const description = fm.description;
  if (description === undefined || description === null) {
    err("description_missing", "description is required", "description");
  } else if (typeof description !== "string") {
    err("description_type", `description must be a string (got ${typeName(description)})`, "description");
  } else if (description.trim() === "") {
    err("description_empty", "description must not be empty", "description");
  } else {
    const len = codePointLength(description);
    if (len > DESCRIPTION_MAX_LENGTH) {
      err("description_length", `description must be at most ${DESCRIPTION_MAX_LENGTH} characters (got ${len})`, "description");
    }
    if (len < 20) {
      warn(
        "description_short",
        "description is very short; describe what the skill does and when to use it",
        "description",
      );
    }
    if (/<\/?[A-Za-z][^>]*>/.test(description)) {
      warn("description_xml_tags", "description contains XML/HTML tags, which some clients reject", "description");
    }
  }

  // license
  if (Object.hasOwn(fm, "license")) {
    const license = fm.license;
    if (typeof license !== "string" || license.trim() === "") {
      err("license_type", "license must be a non-empty string", "license");
    }
  }

  // compatibility
  if (Object.hasOwn(fm, "compatibility")) {
    const c = fm.compatibility;
    if (typeof c !== "string") {
      err("compatibility_type", `compatibility must be a string (got ${typeName(c)})`, "compatibility");
    } else {
      const len = codePointLength(c);
      if (len < 1 || len > COMPATIBILITY_MAX_LENGTH) {
        err(
          "compatibility_length",
          `compatibility must be 1-${COMPATIBILITY_MAX_LENGTH} characters (got ${len})`,
          "compatibility",
        );
      }
    }
  }

  // metadata
  if (Object.hasOwn(fm, "metadata")) {
    const md = fm.metadata;
    if (!isMapping(md)) {
      err("metadata_type", `metadata must be a mapping of string keys to string values (got ${typeName(md)})`, "metadata");
    } else {
      for (const [k, v] of Object.entries(md)) {
        const path = `metadata.${k}`;
        if (typeof v === "string") continue;
        if (typeof v === "number" || typeof v === "boolean") {
          warn(
            "metadata_value_not_string",
            `metadata.${k} should be a string; quote it (e.g. ${k}: "${String(v)}")`,
            path,
          );
        } else {
          err("metadata_value_type", `metadata.${k} must be a string (got ${typeName(v)})`, path);
        }
      }
    }
  }

  // allowed-tools
  if (Object.hasOwn(fm, "allowed-tools")) {
    const at = fm["allowed-tools"];
    if (typeof at === "string") {
      // ok
    } else if (Array.isArray(at) && at.every((t) => typeof t === "string")) {
      warn(
        "allowed_tools_list",
        "allowed-tools should be a space-separated string (e.g. allowed-tools: Bash(git:*) Read)",
        "allowed-tools",
      );
    } else {
      err("allowed_tools_type", `allowed-tools must be a space-separated string (got ${typeName(at)})`, "allowed-tools");
    }
  }

  for (const key of Object.keys(fm)) {
    if (!KNOWN_FRONTMATTER_KEYS.includes(key)) {
      warn(
        "unknown_field",
        `unknown frontmatter field "${key}"; the Agent Skills spec defines ${KNOWN_FRONTMATTER_KEYS.join(", ")} (put custom data under metadata)`,
        key,
      );
    }
  }
  return { errors, warnings };
}

/**
 * Normalizes `allowed-tools` to a space-separated string (lists are joined),
 * or undefined if absent / invalid.
 */
export function allowedToolsString(fm: Frontmatter | null | undefined): string | undefined {
  const at = fm?.["allowed-tools"];
  if (typeof at === "string") return at.trim() || undefined;
  if (Array.isArray(at) && at.every((t) => typeof t === "string")) return at.join(" ").trim() || undefined;
  return undefined;
}

export interface SkillMdValidation extends ValidationReport {
  parsed: ParsedSkillMd;
}

/**
 * Parses and validates a SKILL.md in one go: YAML errors, frontmatter rules,
 * and body checks (empty body, more than 500 lines). Issue paths are
 * frontmatter key paths ("" for document-level issues).
 */
export function validateSkillMd(text: string, opts: ValidateFrontmatterOptions = {}): SkillMdValidation {
  const parsed = parseSkillMd(text);
  const errors = [...parsed.errors];
  const warnings = [...parsed.warnings];
  if (parsed.frontmatter) {
    const r = validateFrontmatter(parsed.frontmatter, opts);
    errors.push(...r.errors);
    warnings.push(...r.warnings);
  }
  if (parsed.errors.length === 0) {
    if (parsed.body.trim() === "") {
      warnings.push({ code: "body_empty", message: "SKILL.md has no instructions after the frontmatter", path: "" });
    }
    const lineCount = text.split("\n").length;
    if (lineCount > SKILL_MD_RECOMMENDED_MAX_LINES) {
      warnings.push({
        code: "skill_md_long",
        message: `SKILL.md has ${lineCount} lines; the spec recommends under ${SKILL_MD_RECOMMENDED_MAX_LINES} (move detail into referenced files)`,
        path: "",
      });
    }
  }
  return { errors, warnings, parsed };
}
