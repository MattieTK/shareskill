/** Built-in secret detection rules (SPEC §8). */

export type Severity = "high" | "medium" | "low";

export interface RuleContext {
  /** The current line. */
  line: string;
  /** All lines of the file. */
  lines: readonly string[];
  /** 0-based index of the current line. */
  index: number;
  /** Full file text. */
  text: string;
  /**
   * Per-file memo shared by every line of one scan (set by `scanText`), so
   * rules can cache whole-file or whole-line facts instead of recomputing
   * them for every match. Optional for callers that build a context by hand.
   */
  memo?: Map<string, unknown>;
}

/** Caches `compute()` under `key` in `ctx.memo` (or just computes it when there is no memo). */
function memo<T>(ctx: RuleContext, key: string, compute: () => T): T {
  if (!ctx.memo) return compute();
  if (ctx.memo.has(key)) return ctx.memo.get(key) as T;
  const v = compute();
  ctx.memo.set(key, v);
  return v;
}

/**
 * Longest stretch of text a rule looks at around a match. Keeps per-match work
 * bounded so scanning stays linear in the file size, even for 1 MiB single-line
 * (minified) files.
 */
const MAX_CONTEXT_CHARS = 512;
const MAX_PEM_BODY_CHARS = 4096;

export interface SecretMatch {
  /** The secret value itself (used only for redaction and checks; never returned). */
  secret: string;
  /** Severity override for this match. */
  severity?: Severity;
}

export interface SecretRule {
  id: string;
  description: string;
  severity: Severity;
  /** Must have the `g` flag. Applied to each line. */
  regex: RegExp;
  /**
   * Extracts the secret from a match (default: capture group 1, or the whole
   * match). Return null if this is not a match (other rules may still match
   * the text), or "ignore" for a known-benign value (e.g. a documentation
   * example) that no other rule should flag either.
   */
  extract?: (m: RegExpExecArray, ctx: RuleContext) => SecretMatch | null | "ignore";
  /** Skip the generic placeholder check (the rule does its own). */
  noPlaceholderCheck?: boolean;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  const n = s.length;
  for (const k of counts.values()) {
    const p = k / n;
    h -= p * Math.log2(p);
  }
  return h;
}

const PLACEHOLDER_WORDS = [
  "example", "sample", "placeholder", "changeme", "change_me", "change-me", "your_", "your-", "yourtoken",
  "yourkey", "yoursecret", "yourpassword", "xxxx", "****", "....", "…", "redacted", "dummy", "fake",
  "insert", "replace", "todo", "foobar", "lorem", "0123456789", "123456789", "abcdefghij", "notreal",
  "not_real", "not-real",
];

/**
 * True for values that are obviously not real secrets: template variables
 * (`${VAR}`, `{{ x }}`, `$(cmd)`, `$VAR`), angle-bracket placeholders,
 * `xxx`/`***`, "example"/"your-token"-style words, repeated characters, or
 * very low variety.
 */
export function isPlaceholder(value: string): boolean {
  const v = value.trim();
  if (v.length === 0) return true;
  const lower = v.toLowerCase();
  if (/[<>]|\$\{|\{\{|\$\(|%\(|%s\b/.test(v)) return true;
  if (/^\$[A-Za-z_]/.test(v)) return true;
  if (/process\.env|os\.environ|getenv|env\(|secrets\./i.test(v)) return true;
  if (PLACEHOLDER_WORDS.some((w) => lower.includes(w))) return true;
  if (/^(.)\1+$/.test(v)) return true;
  if (/(.)\1{5,}/.test(v)) return true; // e.g. "aaaaaa" runs
  if (v.length >= 8 && new Set(v).size < 5) return true;
  return false;
}

function group(m: RegExpExecArray, n: number): string {
  return m[n] ?? m[0];
}

/** Extracts the leading base64 body that follows a PEM header (multi-line or `\n`-escaped). */
function pemBody(afterHeader: string, ctx: RuleContext): string | null {
  // Only the leading base64 body matters; cap the text so a line full of PEM
  // headers can't make each match re-read the rest of the file.
  let text = afterHeader.slice(0, MAX_PEM_BODY_CHARS);
  for (let k = ctx.index + 1; k < Math.min(ctx.lines.length, ctx.index + 4) && text.length < MAX_PEM_BODY_CHARS; k++) {
    text += "\n" + ctx.lines[k]!.slice(0, MAX_PEM_BODY_CHARS);
  }
  const cleaned = text
    .replace(/\\n|\\r/g, "")
    .replace(/^[\s"',+]*/, "")
    .replace(/(Proc-Type|DEK-Info):[^\n]*\n/g, "")
    .replace(/["'\s,+]/g, "");
  const m = /^[A-Za-z0-9+/=]+/.exec(cleaned);
  if (!m || m[0].length < 40) return null;
  if (isPlaceholder(m[0]) || shannonEntropy(m[0]) < 3.5) return null;
  return m[0];
}

const SECRET_KEYWORD =
  "(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|auth[_-]?key|client[_-]?secret|private[_-]?key|credentials?)";

const SECRET_KEYWORD_RE = new RegExp(SECRET_KEYWORD, "i");

/** Characters classes present in a string: lower, upper, digit, symbol. */
function charClasses(s: string): number {
  return (
    Number(/[a-z]/.test(s)) + Number(/[A-Z]/.test(s)) + Number(/[0-9]/.test(s)) + Number(/[^A-Za-z0-9]/.test(s))
  );
}

/**
 * True for values that read like code identifiers or words
 * (`nextLastSignificantToken`, `experimentalS3Credentials`, `?PropertyName`):
 * camel/snake/kebab-case segments averaging 3+ letters. Random tokens split into
 * many 1–2 character segments.
 */
export function looksLikeIdentifier(value: string): boolean {
  const v = value.replace(/^[^A-Za-z0-9_$]+/, "").replace(/[^A-Za-z0-9_$]+$/, "");
  if (!/^[A-Za-z_$][A-Za-z0-9_$.-]*$/.test(v)) return false;
  const segments = v.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+/g) ?? [];
  if (segments.length === 0) return false;
  const letters = segments.filter((s) => !/^[0-9]+$/.test(s));
  const avg = letters.reduce((n, s) => n + s.length, 0) / Math.max(1, letters.length);
  return avg >= 3;
}

const PEM_END = /-----END [A-Z0-9 ]+-----/;
const PEM_BEGIN_PUBLIC =
  /-----BEGIN (?:CERTIFICATE|PUBLIC KEY|RSA PUBLIC KEY|X509 CRL|CERTIFICATE REQUEST|PGP PUBLIC KEY BLOCK)-----/;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]+-----/;
/** How far back (in lines) a BEGIN marker still counts. */
const PEM_LOOKBACK_LINES = 200;

/** PEM marker on a line: 0 none, 1 END, 2 BEGIN public, 3 BEGIN other (END takes priority, as before). */
function pemMarker(line: string): { asCurrent: number; asPrevious: number } {
  if (!line.includes("-----")) return { asCurrent: 0, asPrevious: 0 };
  const end = PEM_END.test(line);
  const begin = PEM_BEGIN_PUBLIC.test(line) ? 2 : PEM_BEGIN.test(line) ? 3 : 0;
  // The current line ignores its own END marker; earlier lines check END first.
  return { asCurrent: begin, asPrevious: end ? 1 : begin };
}

/**
 * True if the current line is inside a CERTIFICATE / PUBLIC KEY PEM block:
 * the nearest PEM marker at or above it (within 200 lines) opens a public block.
 * The markers of the whole file are computed once per scan.
 */
function insidePublicPemBlock(ctx: RuleContext): boolean {
  const info = memo(ctx, "pem", () => {
    const current = new Uint8Array(ctx.lines.length);
    // lastMarker[i] = index of the nearest line < i with a marker (asPrevious != 0), or -1.
    const lastMarker = new Int32Array(ctx.lines.length);
    const previous = new Uint8Array(ctx.lines.length);
    let last = -1;
    for (let i = 0; i < ctx.lines.length; i++) {
      lastMarker[i] = last;
      const m = pemMarker(ctx.lines[i]!);
      current[i] = m.asCurrent;
      previous[i] = m.asPrevious;
      if (m.asPrevious) last = i;
    }
    return { current, previous, lastMarker };
  });
  const own = info.current[ctx.index]!;
  if (own) return own === 2;
  const k = info.lastMarker[ctx.index]!;
  if (k < 0 || k < ctx.index - PEM_LOOKBACK_LINES) return false;
  return info.previous[k] === 2;
}

/** True if a base64 string decodes to mostly printable ASCII (encoded prose, not key material). */
function decodesToText(b64: string): boolean {
  const bin = decodeBase64Url(b64.replace(/=+$/, ""));
  if (!bin || bin.length < 16) return false;
  let printable = 0;
  for (let i = 0; i < bin.length; i++) {
    const c = bin.charCodeAt(i);
    if ((c >= 0x20 && c < 0x7f) || c === 0x0a || c === 0x0d || c === 0x09) printable++;
  }
  return printable / bin.length > 0.95;
}

function decodeBase64Url(s: string): string | null {
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    return atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
}

export const BUILTIN_RULES: readonly SecretRule[] = [
  {
    id: "gcp-service-account",
    description: "Google Cloud service account private key",
    severity: "high",
    regex: /"private_key"\s*:\s*"-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    noPlaceholderCheck: true,
    extract: (m, ctx) => {
      if (!memo(ctx, "gcp-type", () => /"type"\s*:\s*"service_account"/.test(ctx.text))) return null;
      const body = pemBody(ctx.line.slice(m.index + m[0].length), ctx);
      return body ? { secret: body } : null;
    },
  },
  {
    id: "private-key",
    description: "Private key (PEM block)",
    severity: "high",
    regex: /-----BEGIN ((?:RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED|SSH2|PuTTY) )?PRIVATE KEY(?: BLOCK)?-----/g,
    noPlaceholderCheck: true,
    extract: (m, ctx) => {
      const body = pemBody(ctx.line.slice(m.index + m[0].length), ctx);
      return body ? { secret: body } : null;
    },
  },
  {
    id: "aws-access-key-id",
    description: "AWS access key ID",
    severity: "high",
    regex: /\b((?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16})\b/g,
  },
  {
    id: "aws-secret-access-key",
    description: "AWS secret access key",
    severity: "high",
    regex: /aws.{0,24}?(?:secret|private).{0,24}?["'=:\s]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi,
    extract: (m) => {
      const s = group(m, 1);
      return shannonEntropy(s) >= 3.5 && charClasses(s) >= 2 ? { secret: s } : null;
    },
  },
  {
    id: "github-token",
    description: "GitHub token",
    severity: "high",
    regex: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{50,255})\b/g,
  },
  {
    id: "gitlab-token",
    description: "GitLab token",
    severity: "high",
    regex: /\b(gl(?:pat|dt|rt|ptt|ft|cbt|oas|soat|imt|agent)-[A-Za-z0-9_-]{20,})/g,
  },
  {
    id: "slack-webhook",
    description: "Slack incoming webhook URL",
    severity: "high",
    regex: /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/([A-Za-z0-9+/_-]{20,})/g,
  },
  {
    id: "slack-token",
    description: "Slack token",
    severity: "high",
    regex: /\b(xox[abposr]-(?:[0-9]+-)?[A-Za-z0-9-]{10,}|xapp-[0-9]-[A-Z0-9]+-[0-9]+-[A-Za-z0-9]+)/g,
  },
  {
    id: "stripe-key",
    description: "Stripe secret or restricted key",
    severity: "high",
    regex: /\b((?:sk|rk)_(live|test)_[A-Za-z0-9]{20,})\b/g,
    extract: (m) => ({ secret: m[1]!, severity: m[2] === "live" ? "high" : "medium" }),
  },
  {
    id: "stripe-webhook-secret",
    description: "Stripe webhook signing secret",
    severity: "medium",
    regex: /\b(whsec_[A-Za-z0-9]{24,})\b/g,
  },
  {
    id: "anthropic-api-key",
    description: "Anthropic API key",
    severity: "high",
    regex: /\b(sk-ant-[a-z0-9]{2,10}-[A-Za-z0-9_-]{32,})/g,
  },
  {
    id: "openai-api-key",
    description: "OpenAI API key",
    severity: "high",
    regex:
      /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}|sk-[A-Za-z0-9]{48})(?![A-Za-z0-9_-])/g,
  },
  {
    id: "google-api-key",
    description: "Google API key",
    severity: "high",
    regex: /\b(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g,
  },
  {
    id: "npm-token",
    description: "npm access token",
    severity: "high",
    regex: /\b(npm_[A-Za-z0-9]{36})\b/g,
  },
  {
    id: "npmrc-auth-token",
    description: "npm registry auth token (.npmrc _authToken)",
    severity: "high",
    regex: /(?:^\s*|:)_auth(?:Token)?\s*=\s*["']?([^\s"']{16,})/g,
  },
  {
    id: "cloudflare-api-token",
    description: "Cloudflare API token or global API key",
    severity: "high",
    regex:
      /(?:cloudflare|\bcf)[_\-. ]*(?:api[_\-. ]*)?(?:token|key)["']?\s*(?:=|:=|:|=>)\s*["']?([A-Za-z0-9_-]{37,40})(?![A-Za-z0-9_-])/gi,
    extract: (m) => {
      const s = m[1]!;
      return shannonEntropy(s) >= 3.5 ? { secret: s } : null;
    },
  },
  {
    id: "jwt",
    description: "JSON Web Token",
    severity: "medium",
    // Starts where a base64url run starts (not after "-" inside one), and each
    // segment is taken atomically with `(?=(…))\N`: otherwise a line like
    // "eyJ-eyJ-eyJ-…" re-scans the rest of the run from every "eyJ" (quadratic).
    regex: /(?<![A-Za-z0-9_-])(eyJ(?=([A-Za-z0-9_-]{8,}))\2\.eyJ(?=([A-Za-z0-9_-]{8,}))\3\.(?=([A-Za-z0-9_-]{16,}))\4)/g,
    extract: (m) => {
      const s = m[1]!;
      const header = decodeBase64Url(s.split(".")[0]!);
      if (!header || !/"(alg|typ)"/.test(header)) return null;
      const payload = decodeBase64Url(s.split(".")[1]!) ?? "";
      if (/John Doe|"sub":\s*"1234567890"/.test(payload)) return "ignore"; // jwt.io example token
      return { secret: s };
    },
  },
  {
    id: "connection-string",
    description: "Connection string with embedded credentials",
    severity: "high",
    regex:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|sqlserver|clickhouse|snowflake|s?ftp|smtps?|ldaps?|https?):\/\/([^\s:@/'"]+):([^\s@/'"]+)@[^\s/'"?#]+/gi,
    extract: (m) => {
      const user = m[1]!;
      const pass = m[2]!;
      const lower = pass.toLowerCase();
      if (pass.length < 6 || pass === user) return null;
      if (/^(password|passwd|pass|pwd|secret|admin|root|postgres|mysql|guest|test|user|changeme)\d*$/.test(lower)) {
        return null;
      }
      return { secret: pass };
    },
  },
];

/** The generic `key = value` rule (runs after provider rules and custom patterns). */
export const GENERIC_ASSIGNMENT_RULE: SecretRule = {
  id: "generic-secret-assignment",
  description: "Hard-coded password/secret/token assignment",
  severity: "medium",
  // Linear-time form of `([\w.-]*KEYWORD[\w.-]*)…(["'`]?)([^\s"'`,;]{12,})\2`:
  // - the key may only start where an identifier run starts (lookbehind), the
  //   leftmost position the old pattern could match from anyway;
  // - a lazy lookahead checks the run contains a keyword, then `(?=(…+))\1`
  //   takes the whole run atomically (no backtracking into it, which made the
  //   old pattern cubic on lines like "passwordpassword…");
  // - the value is taken atomically the same way. It can't contain quotes, so
  //   backtracking could never have produced a different match.
  // Groups: 1 = key, 2 = opening quote, 3 = value.
  regex: new RegExp(
    `(?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*?${SECRET_KEYWORD})(?=([A-Za-z0-9_.-]+))\\1["']?\\s*(?:=|:=|:|=>)\\s*(["'\`]?)(?=([^\\s"'\`,;]{12,}))\\3\\2`,
    "gi",
  ),
  extract: (m) => {
    const key = m[1]!.toLowerCase();
    const value = m[3]!;
    if (/(_|-|\.)(path|file|url|uri|name|env|length|type|header|field|id|count|ttl|expiry|expires|endpoint|prefix)$/.test(key)) {
      return null;
    }
    if (/[(){}[\]]/.test(value)) return null; // code, not a literal
    if (/^(\.{0,2}\/|~\/|[a-z][a-z0-9+.-]*:)/i.test(value)) return null; // paths, URLs, URNs/ARNs
    if (/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(value)) return null; // a.b.c references
    if (/^(true|false|null|none|undefined)$/i.test(value)) return null;
    if (looksLikeIdentifier(value)) return null;
    if (/\?\.|=>|===?|&&|\|\|/.test(value)) return null; // expressions
    if (charClasses(value) < 2 || shannonEntropy(value) < 3.2) return null;
    // Unquoted values must look like a token, not a word or expression.
    if (m[2] === "" && !/[0-9]/.test(value)) return null;
    return { secret: value };
  },
};

const B64_TOKEN = /[A-Za-z0-9+/_-]{40,}={0,2}/g;
const HEX_TOKEN = /\b[a-fA-F0-9]{32,}\b/g;

/** High-entropy base64/hex strings (runs last). */
export const ENTROPY_RULES: readonly SecretRule[] = [
  {
    id: "high-entropy-base64",
    description: "High-entropy base64 string (possible secret)",
    severity: "low",
    regex: B64_TOKEN,
    extract: (m, ctx) => {
      const s = m[0];
      // Only the text just before the token matters (scheme, data: prefix, SRI
      // algorithm); a bounded window keeps long minified lines linear.
      const before = ctx.line.slice(Math.max(0, m.index - MAX_CONTEXT_CHARS), m.index);
      const lastWs = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t"), before.lastIndexOf("("), before.lastIndexOf('"'));
      const tokenPrefix = before.slice(lastWs + 1);
      if (tokenPrefix.includes("://") || /(data:[^,]*,|base64,)$/.test(before) || /sha(1|256|384|512)-$/i.test(before)) {
        return null;
      }
      if (s.startsWith("//") && /[a-z][a-z0-9+.-]*:$/i.test(before)) return null; // URL
      if (looksLikeIdentifier(s)) return null;
      if (insidePublicPemBlock(ctx)) return null; // certificates / public keys are not secrets
      if (/^sha(1|256|384|512)-/i.test(s)) return null; // subresource integrity
      if (/^[a-fA-F0-9]+$/.test(s)) return null; // hex handled separately
      if (!/[a-z]/.test(s) || !/[A-Z]/.test(s) || !/[0-9]/.test(s)) return null;
      if (decodesToText(s)) return null;
      if (s.includes("/") && s.split("/").every((p) => p.length <= 12 || looksLikeIdentifier(p))) return null; // path-like
      return shannonEntropy(s) >= 4.3 ? { secret: s } : null;
    },
  },
  {
    id: "high-entropy-hex",
    description: "High-entropy hex string next to a secret-like keyword",
    severity: "low",
    regex: HEX_TOKEN,
    extract: (m, ctx) => {
      // Hex strings are usually hashes/commit IDs; only flag them in secret-ish context.
      // Whole-line facts, computed once per line rather than once per match.
      const eligible = memo(ctx, `hex-line:${ctx.index}`, () => {
        const lower = ctx.line.toLowerCase();
        return SECRET_KEYWORD_RE.test(lower) && !/sha|hash|digest|checksum|commit|integrity|fingerprint/.test(lower);
      });
      if (!eligible) return null;
      return shannonEntropy(m[0]) >= 3.0 ? { secret: m[0] } : null;
    },
  },
];
