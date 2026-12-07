/**
 * Secret scanning (SPEC §8). Findings never contain the secret itself: only
 * a redacted preview showing at most its first 4 characters followed by `…`.
 */
import { utf8Decode } from "../util/bytes.ts";
import {
  BUILTIN_RULES,
  ENTROPY_RULES,
  GENERIC_ASSIGNMENT_RULE,
  isPlaceholder,
  type RuleContext,
  type SecretRule,
  type Severity,
} from "./rules.ts";

export { BUILTIN_RULES, isPlaceholder, shannonEntropy, type SecretRule, type Severity } from "./rules.ts";

/** The same-line marker that suppresses findings on that line. */
export const ALLOW_SECRET_MARKER = "shareskill:allow-secret";

export interface Finding {
  /** Stable short hash of rule + path + line (12 hex chars). */
  id: string;
  /** Rule id, e.g. `aws-access-key-id`, or `custom:<id>` for extra patterns. */
  rule: string;
  path: string;
  /** 1-based line number. */
  line: number;
  /** 1-based column of the secret. */
  column: number;
  /** Redacted: at most the first 4 characters of the secret, then `…`. */
  preview: string;
  severity: Severity;
  /** Human-readable rule description. */
  description: string;
}

/** A company-specific pattern, as stored in `EXTRA_SECRET_PATTERNS`. */
export interface ExtraSecretPattern {
  id: string;
  /** JavaScript regex source. Capture group 1 (if any) is the secret, else the whole match. */
  regex: string;
  description: string;
  /** Default "high". */
  severity?: Severity;
}

export interface ScanOptions {
  extraPatterns?: readonly ExtraSecretPattern[];
}

export interface ScanResult {
  /** Unsuppressed findings, sorted by path then line. */
  findings: Finding[];
  /** Findings on lines carrying `shareskill:allow-secret`. */
  suppressed: Finding[];
}

/** A file to scan: bytes or text. Files with `kind: "image"` or binary content are skipped. */
export interface ScanFile {
  path: string;
  data?: Uint8Array;
  text?: string;
  kind?: "text" | "image";
}

/** Redacts a secret: at most the first 4 characters (fewer for short values) followed by `…`. */
export function redactSecret(secret: string): string {
  const chars = [...secret];
  const show = Math.max(0, Math.min(4, Math.floor(chars.length / 4)));
  return `${chars.slice(0, show).join("")}…`;
}

/** Stable 12-hex-char finding id for rule + path + line (cyrb53-based, sync). */
export function findingId(rule: string, path: string, line: number): string {
  const str = `${rule}\u0000${path}\u0000${line}`;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4) + (h1 >>> 0).toString(16).padStart(8, "0");
}

/**
 * Parses and validates the `EXTRA_SECRET_PATTERNS` env var (a JSON array of
 * `{id, regex, description, severity?}`). Returns [] for empty input; throws
 * an Error with a descriptive message if it is malformed or a regex is invalid.
 */
export function parseExtraSecretPatterns(json: string | undefined | null): ExtraSecretPattern[] {
  if (!json || !json.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    throw new Error(`EXTRA_SECRET_PATTERNS is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error("EXTRA_SECRET_PATTERNS must be a JSON array");
  return parsed.map((p, i) => {
    if (typeof p !== "object" || p === null) throw new Error(`EXTRA_SECRET_PATTERNS[${i}] must be an object`);
    const { id, regex, description, severity } = p as Record<string, unknown>;
    if (typeof id !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(id)) {
      throw new Error(`EXTRA_SECRET_PATTERNS[${i}].id must be a short identifier`);
    }
    if (typeof regex !== "string" || regex === "") throw new Error(`EXTRA_SECRET_PATTERNS[${i}].regex must be a string`);
    try {
      new RegExp(regex, "g");
    } catch (e) {
      throw new Error(`EXTRA_SECRET_PATTERNS[${i}].regex is invalid: ${(e as Error).message}`);
    }
    if (typeof description !== "string") throw new Error(`EXTRA_SECRET_PATTERNS[${i}].description must be a string`);
    if (severity !== undefined && severity !== "high" && severity !== "medium" && severity !== "low") {
      throw new Error(`EXTRA_SECRET_PATTERNS[${i}].severity must be high, medium or low`);
    }
    return { id, regex, description, ...(severity ? { severity: severity as Severity } : {}) };
  });
}

function compileExtra(p: ExtraSecretPattern): SecretRule {
  let regex: RegExp;
  try {
    regex = new RegExp(p.regex, "g");
  } catch (e) {
    throw new Error(`Invalid extra secret pattern "${p.id}": ${(e as Error).message}`);
  }
  return {
    id: `custom:${p.id}`,
    description: p.description,
    severity: p.severity ?? "high",
    regex,
  };
}

interface Span {
  start: number;
  end: number;
}

/**
 * The text spans already claimed on a line. They never overlap (a span is only
 * added when it doesn't overlap an existing one), so they are kept sorted by
 * start and checked with a binary search: O(log n) per match instead of O(n),
 * which matters on long minified lines with thousands of matches.
 */
class SpanSet {
  private readonly spans: Span[] = [];
  /** Index of the first span whose end is after `pos`. */
  private firstEndingAfter(pos: number): number {
    let lo = 0;
    let hi = this.spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.spans[mid]!.end <= pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  overlaps(s: Span): boolean {
    const i = this.firstEndingAfter(s.start);
    return i < this.spans.length && this.spans[i]!.start < s.end;
  }
  add(s: Span): void {
    this.spans.splice(this.firstEndingAfter(s.start), 0, s);
  }
}

/** Scans one text file. */
export function scanText(path: string, text: string, opts: ScanOptions = {}): ScanResult {
  const rules: SecretRule[] = [
    ...BUILTIN_RULES,
    ...(opts.extraPatterns ?? []).map(compileExtra),
    GENERIC_ASSIGNMENT_RULE,
    ...ENTROPY_RULES,
  ];
  const findings: Finding[] = [];
  const suppressed: Finding[] = [];
  const lines = text.split(/\r?\n/);
  const seenIds = new Set<string>();
  const memo = new Map<string, unknown>();

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.length === 0) continue;
    const ctx: RuleContext = { line, lines, index, text, memo };
    const spans = new SpanSet();
    const allowed = line.includes(ALLOW_SECRET_MARKER);
    for (const rule of rules) {
      rule.regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.regex.exec(line)) !== null) {
        if (m[0].length === 0) {
          rule.regex.lastIndex++;
          continue;
        }
        const span = { start: m.index, end: m.index + m[0].length };
        if (spans.overlaps(span)) continue;
        const match = rule.extract ? rule.extract(m, ctx) : { secret: m[1] ?? m[0] };
        if (match === "ignore") {
          spans.add(span);
          continue;
        }
        if (!match || !match.secret) continue;
        if (!rule.noPlaceholderCheck && isPlaceholder(match.secret)) {
          spans.add(span); // consumed: weaker rules must not re-flag the placeholder
          continue;
        }
        spans.add(span);
        const id = findingId(rule.id, path, index + 1);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const secretOffset = line.indexOf(match.secret, m.index);
        const finding: Finding = {
          id,
          rule: rule.id,
          path,
          line: index + 1,
          column: (secretOffset >= 0 ? secretOffset : m.index) + 1,
          preview: redactSecret(match.secret),
          severity: match.severity ?? rule.severity,
          description: rule.description,
        };
        (allowed ? suppressed : findings).push(finding);
      }
    }
  }
  return { findings, suppressed };
}

function isBinary(data: Uint8Array): boolean {
  const n = Math.min(data.length, 8192);
  for (let i = 0; i < n; i++) if (data[i] === 0) return true;
  return false;
}

/**
 * Scans text files for secrets. Image files and binary content are skipped.
 * Returns unsuppressed findings and (separately) findings suppressed with
 * `shareskill:allow-secret`, each sorted by path, line, column.
 * Throws if an extra pattern's regex is invalid.
 */
export function scanFiles(files: readonly ScanFile[], opts: ScanOptions = {}): ScanResult {
  const findings: Finding[] = [];
  const suppressed: Finding[] = [];
  for (const f of files) {
    if (f.kind === "image") continue;
    let text: string;
    if (typeof f.text === "string") text = f.text;
    else if (f.data) {
      if (isBinary(f.data)) continue;
      text = utf8Decode(f.data);
    } else continue;
    const r = scanText(f.path, text, opts);
    findings.push(...r.findings);
    suppressed.push(...r.suppressed);
  }
  const order = (a: Finding, b: Finding) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || a.column - b.column;
  return { findings: findings.sort(order), suppressed: suppressed.sort(order) };
}
