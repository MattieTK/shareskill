/**
 * A small YAML subset parser for SKILL.md frontmatter.
 *
 * Supported: block mappings and sequences (nested), plain / single-quoted /
 * double-quoted scalars (multi-line, with escapes), literal `|` and folded `>`
 * block scalars (chomping and indentation indicators), flow sequences and
 * mappings (`[a, b]`, `{a: b}`), comments, and YAML 1.2 core-schema scalar
 * resolution (null, booleans, ints, floats).
 *
 * Not supported (reported as errors): anchors, aliases, tags, multiple
 * documents, complex keys, tabs used for indentation.
 *
 * Leniency: an unquoted value containing `: ` (e.g. `description: Use when: X`)
 * is invalid YAML but common in hand-written frontmatter; it is accepted as a
 * string and reported as a warning.
 */

export class YamlError extends Error {
  /** 1-based line number within the YAML source. */
  readonly line: number;
  constructor(message: string, line: number) {
    super(`line ${line}: ${message}`);
    this.name = "YamlError";
    this.line = line;
  }
}

export interface YamlWarning {
  message: string;
  line: number;
}

export interface YamlParseResult {
  value: unknown;
  warnings: YamlWarning[];
}

interface Line {
  /** 1-based line number. */
  no: number;
  raw: string;
  indent: number;
  /** Line content after indentation. */
  text: string;
  /** Blank or comment-only line. */
  skip: boolean;
}

const NULLS = new Set(["", "~", "null", "Null", "NULL"]);
const TRUES = new Set(["true", "True", "TRUE"]);
const FALSES = new Set(["false", "False", "FALSE"]);

/** YAML 1.2 core schema resolution of a plain scalar. */
export function resolvePlainScalar(text: string): unknown {
  if (NULLS.has(text)) return null;
  if (TRUES.has(text)) return true;
  if (FALSES.has(text)) return false;
  if (/^[-+]?[0-9]+$/.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : text;
  }
  if (/^0o[0-7]+$/.test(text)) return parseInt(text.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/.test(text)) return parseInt(text.slice(2), 16);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(text)) return Number(text);
  if (/^[-+]?\.(inf|Inf|INF)$/.test(text)) return text.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(nan|NaN|NAN)$/.test(text)) return NaN;
  return text;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class Parser {
  private lines: Line[];
  private i = 0;
  readonly warnings: YamlWarning[] = [];

  constructor(src: string) {
    this.lines = src.split("\n").map((raw, idx) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      let indent = 0;
      while (line[indent] === " ") indent++;
      const text = line.slice(indent);
      const skip = text.trim() === "" || text.startsWith("#");
      return { no: idx + 1, raw: line, indent, text, skip };
    });
  }

  parseDocument(): unknown {
    for (const l of this.lines) {
      if (l.raw.startsWith("\t") && l.raw.trim() !== "") throw new YamlError("tabs are not allowed for indentation", l.no);
      if (l.indent === 0 && (l.text === "---" || l.text.startsWith("--- ") || l.text === "...")) {
        throw new YamlError("multiple YAML documents are not supported", l.no);
      }
    }
    const first = this.peek();
    if (!first) return null;
    if (first.indent !== 0) throw new YamlError("unexpected indentation", first.no);
    const value = this.parseBlock(0);
    const rest = this.peek();
    if (rest) throw new YamlError("unexpected content (check indentation)", rest.no);
    return value;
  }

  /** Next non-skip line, without consuming it. */
  private peek(): Line | undefined {
    while (this.i < this.lines.length && this.lines[this.i]!.skip) this.i++;
    return this.lines[this.i];
  }

  private isSeqItem(text: string): boolean {
    return text === "-" || text.startsWith("- ");
  }

  private parseBlock(indent: number): unknown {
    const line = this.peek()!;
    if (this.isSeqItem(line.text)) return this.parseSequence(indent);
    return this.parseMapping(indent);
  }

  private parseMapping(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new YamlError("unexpected indentation", line.no);
      if (this.isSeqItem(line.text)) break;
      const kv = this.splitKey(line.text, line.no);
      if (!kv) throw new YamlError(`expected "key: value", got "${truncate(line.text)}"`, line.no);
      if (Object.prototype.hasOwnProperty.call(out, kv.key)) {
        throw new YamlError(`duplicate key "${kv.key}"`, line.no);
      }
      this.i++;
      const value = this.parseValue(kv.rest, indent, line.no, true);
      Object.defineProperty(out, kv.key, { value, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }

  private parseSequence(indent: number): unknown[] {
    const out: unknown[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new YamlError("unexpected indentation", line.no);
      if (!this.isSeqItem(line.text)) break;
      let offset = 1;
      while (line.text[offset] === " ") offset++;
      const rest = line.text.slice(offset);
      if (rest === "" || rest.startsWith("#")) {
        this.i++;
        const next = this.peek();
        out.push(next && next.indent > indent ? this.parseBlock(next.indent) : null);
        continue;
      }
      const childIndent = indent + offset;
      if (this.isSeqItem(rest) || this.splitKey(rest, line.no, true)) {
        // Re-interpret the rest of the line as a nested block at the item's indentation.
        this.lines[this.i] = { ...line, indent: childIndent, text: rest };
        out.push(this.parseBlock(childIndent));
        continue;
      }
      this.i++;
      out.push(this.parseValue(rest, indent, line.no, false));
    }
    return out;
  }

  /**
   * Splits `key: rest`. Returns null if the text is not a mapping entry.
   * With `probe`, never throws.
   */
  private splitKey(text: string, lineNo: number, probe = false): { key: string; rest: string } | null {
    const q = text[0];
    if (q === '"' || q === "'") {
      let parsed: { value: string; end: number } | null;
      try {
        parsed = q === '"' ? parseDoubleQuoted(text, 0) : parseSingleQuoted(text, 0);
      } catch (e) {
        if (probe) return null;
        throw new YamlError((e as Error).message, lineNo);
      }
      if (!parsed) return null;
      const after = text.slice(parsed.end);
      const m = /^[ ]*:(?:[ ]+|$)/.exec(after);
      if (!m) return null;
      return { key: parsed.value, rest: after.slice(m[0].length) };
    }
    if (q === "?" && (text.length === 1 || text[1] === " ")) {
      if (probe) return null;
      throw new YamlError("complex mapping keys are not supported", lineNo);
    }
    if (q === "[" || q === "{" || q === "#") return null;
    const m = /:(?:[ ]+|$)/.exec(text);
    if (!m) return null;
    const key = text.slice(0, m.index).trimEnd();
    if (key === "" || / #/.test(key)) return null;
    return { key, rest: text.slice(m.index + m[0].length) };
  }

  /** Parses the value that follows `key:` or `- ` on a line already consumed. */
  private parseValue(rest: string, parentIndent: number, lineNo: number, inMapping: boolean): unknown {
    const trimmed = rest.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      const next = this.peek();
      if (next && next.indent > parentIndent) return this.parseBlock(next.indent);
      if (inMapping && next && next.indent === parentIndent && this.isSeqItem(next.text)) {
        return this.parseSequence(parentIndent);
      }
      return null;
    }
    const c = trimmed[0]!;
    if (c === "|" || c === ">") return this.parseBlockScalar(trimmed, parentIndent, lineNo);
    if (c === '"' || c === "'") return this.parseQuoted(rest.trimStart(), lineNo);
    if (c === "[" || c === "{") return this.parseFlow(trimmed, lineNo);
    if (c === "&" || c === "*") throw new YamlError("anchors and aliases are not supported", lineNo);
    if (c === "!") throw new YamlError("tags are not supported", lineNo);
    if (c === "@" || c === "`") {
      throw new YamlError(`a plain value cannot start with "${c}"; quote the value`, lineNo);
    }
    if (c === "%") throw new YamlError("directives are not supported", lineNo);
    return this.parsePlain(trimmed, parentIndent, lineNo);
  }

  private parsePlain(first: string, parentIndent: number, lineNo: number): unknown {
    const parts = [stripComment(first)];
    let multiline = false;
    // Continuation lines: more indented than the parent, until a blank-line-separated end.
    let pendingBlank = 0;
    while (this.i < this.lines.length) {
      const l = this.lines[this.i]!;
      if (l.text.trim() === "") {
        pendingBlank++;
        this.i++;
        continue;
      }
      if (l.indent <= parentIndent || l.text.startsWith("#")) break;
      if (this.splitKey(l.text, l.no, true)) {
        throw new YamlError("unexpected indented mapping entry (check indentation, or quote the value)", l.no);
      }
      multiline = true;
      parts.push(pendingBlank > 0 ? "\n".repeat(pendingBlank) : " ");
      parts.push(stripComment(l.text.trim()));
      pendingBlank = 0;
      this.i++;
    }
    if (pendingBlank > 0) {
      // Give the blank lines back so the outer parser can skip them.
      this.i -= pendingBlank;
    }
    const text = parts.join("");
    if (/: /.test(text) || text.endsWith(":")) {
      this.warnings.push({
        message: `unquoted value contains ": " which strict YAML parsers reject; quote the value`,
        line: lineNo,
      });
    }
    return multiline ? text : resolvePlainScalar(text);
  }

  private parseQuoted(start: string, lineNo: number): string {
    const q = start[0]!;
    let src = start;
    let j = this.i;
    for (;;) {
      let parsed: { value: string; end: number } | null;
      try {
        parsed = q === '"' ? parseDoubleQuoted(src, 0) : parseSingleQuoted(src, 0);
      } catch (e) {
        throw new YamlError((e as Error).message, lineNo);
      }
      if (parsed) {
        const after = src.slice(parsed.end).trim();
        if (after !== "" && !after.startsWith("#")) {
          throw new YamlError(`unexpected text after quoted string: "${truncate(after)}"`, this.lines[j - 1]?.no ?? lineNo);
        }
        this.i = j;
        return parsed.value;
      }
      if (j >= this.lines.length) throw new YamlError("unterminated quoted string", lineNo);
      src += "\n" + this.lines[j]!.raw;
      j++;
    }
  }

  private parseFlow(start: string, lineNo: number): unknown {
    let src = start;
    let j = this.i;
    for (;;) {
      const fp = new FlowParser(src);
      const result = fp.tryParse();
      if (result.ok) {
        const after = src.slice(result.end).trim();
        if (after !== "" && !after.startsWith("#")) {
          throw new YamlError(`unexpected text after flow collection: "${truncate(after)}"`, lineNo);
        }
        this.i = j;
        return result.value;
      }
      if (!result.incomplete) throw new YamlError(result.error, lineNo);
      if (j >= this.lines.length) throw new YamlError("unterminated flow collection", lineNo);
      src += "\n" + this.lines[j]!.raw;
      j++;
    }
  }

  private parseBlockScalar(header: string, parentIndent: number, lineNo: number): string {
    const m = /^([|>])([+-]?)([1-9]?)([+-]?)(\s+#.*)?\s*$/.exec(header);
    if (!m || (m[2] && m[4])) throw new YamlError(`invalid block scalar header "${header}"`, lineNo);
    const folded = m[1] === ">";
    const chomp = m[2] || m[4] || "";
    const explicit = m[3] ? parseInt(m[3], 10) : 0;

    // Collect candidate lines.
    let contentIndent = explicit ? parentIndent + explicit : 0;
    const body: string[] = [];
    let j = this.i;
    if (!contentIndent) {
      for (let k = j; k < this.lines.length; k++) {
        const l = this.lines[k]!;
        if (l.raw.trim() === "") continue;
        contentIndent = l.indent;
        break;
      }
      if (contentIndent <= parentIndent) contentIndent = parentIndent + 1; // empty scalar
    }
    for (; j < this.lines.length; j++) {
      const l = this.lines[j]!;
      if (l.raw.trim() === "") {
        body.push("");
        continue;
      }
      if (l.indent < contentIndent) break;
      body.push(l.raw.slice(contentIndent));
    }
    // Trailing blank lines belong to the scalar only for chomping; give back the rest.
    let trailing = 0;
    while (body.length > 0 && body[body.length - 1] === "") {
      body.pop();
      trailing++;
    }
    this.i = j;
    // Leave trailing blank lines consumed; they're skippable anyway.

    let text: string;
    if (!folded) {
      text = body.join("\n");
    } else {
      text = "";
      let pendingBreaks = 0;
      let prevMore = false;
      let first = true;
      for (const l of body) {
        if (l === "") {
          pendingBreaks++;
          continue;
        }
        const more = l[0] === " " || l[0] === "\t";
        if (first) text += "\n".repeat(pendingBreaks);
        else if (pendingBreaks === 0) text += more || prevMore ? "\n" : " ";
        else text += "\n".repeat(more || prevMore ? pendingBreaks + 1 : pendingBreaks);
        text += l;
        pendingBreaks = 0;
        prevMore = more;
        first = false;
      }
      if (first && pendingBreaks > 0) text = "";
    }
    if (body.length === 0) return chomp === "+" ? "\n".repeat(trailing) : "";
    if (chomp === "-") return text;
    if (chomp === "+") return `${text}\n${"\n".repeat(trailing)}`;
    return `${text}\n`;
  }
}

function truncate(s: string, n = 40): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** Strips a trailing ` # comment` from a plain scalar. */
function stripComment(text: string): string {
  const idx = text.search(/\s#/);
  return (idx >= 0 ? text.slice(0, idx) : text).trimEnd();
}

/**
 * Parses a double-quoted scalar starting at `start` (the opening quote).
 * Returns null if the closing quote has not been seen yet (input incomplete).
 */
export function parseDoubleQuoted(src: string, start: number): { value: string; end: number } | null {
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') return { value: out, end: i + 1 };
    if (c === "\\") {
      const n = src[i + 1];
      if (n === undefined) return null;
      i += 2;
      switch (n) {
        case "0": out += "\0"; break;
        case "a": out += "\x07"; break;
        case "b": out += "\b"; break;
        case "t": case "\t": out += "\t"; break;
        case "n": out += "\n"; break;
        case "v": out += "\v"; break;
        case "f": out += "\f"; break;
        case "r": out += "\r"; break;
        case "e": out += "\x1b"; break;
        case " ": out += " "; break;
        case '"': out += '"'; break;
        case "/": out += "/"; break;
        case "\\": out += "\\"; break;
        case "N": out += "\u0085"; break;
        case "_": out += "\u00a0"; break;
        case "L": out += "\u2028"; break;
        case "P": out += "\u2029"; break;
        case "x": case "u": case "U": {
          const len = n === "x" ? 2 : n === "u" ? 4 : 8;
          const hex = src.slice(i, i + len);
          if (hex.length < len) return null;
          if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error(`invalid escape \\${n}${hex}`);
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff) throw new Error(`invalid escape \\${n}${hex}`);
          out += String.fromCodePoint(cp);
          i += len;
          break;
        }
        case "\n": {
          // Escaped line break: join without a space, skipping leading whitespace.
          while (src[i] === " " || src[i] === "\t") i++;
          break;
        }
        default:
          throw new Error(`invalid escape sequence \\${n}`);
      }
      continue;
    }
    if (c === "\n") {
      const folded = foldBreak(src, i, out);
      out = folded.out;
      i = folded.i;
      continue;
    }
    out += c;
    i++;
  }
  return null;
}

/** Parses a single-quoted scalar ('' is an escaped quote). Null if incomplete. */
export function parseSingleQuoted(src: string, start: number): { value: string; end: number } | null {
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "'") {
      if (src[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, end: i + 1 };
    }
    if (c === "\n") {
      const folded = foldBreak(src, i, out);
      out = folded.out;
      i = folded.i;
      continue;
    }
    out += c;
    i++;
  }
  return null;
}

/** Line folding inside quoted scalars: one break → space, n+1 breaks → n newlines. */
function foldBreak(src: string, i: number, out: string): { out: string; i: number } {
  let trimmed = out.replace(/[ \t]+$/, "");
  let breaks = 0;
  while (i < src.length) {
    if (src[i] === "\n") {
      breaks++;
      i++;
    } else if (src[i] === " " || src[i] === "\t" || src[i] === "\r") {
      i++;
    } else break;
  }
  trimmed += breaks === 1 ? " " : "\n".repeat(breaks - 1);
  return { out: trimmed, i };
}

type FlowResult =
  | { ok: true; value: unknown; end: number }
  | { ok: false; incomplete: boolean; error: string };

class Incomplete extends Error {}

class FlowParser {
  private i = 0;
  private readonly src: string;
  constructor(src: string) {
    this.src = src;
  }

  tryParse(): FlowResult {
    try {
      const value = this.parseNode();
      return { ok: true, value, end: this.i };
    } catch (e) {
      if (e instanceof Incomplete) return { ok: false, incomplete: true, error: "unterminated flow collection" };
      return { ok: false, incomplete: false, error: (e as Error).message };
    }
  }

  private ws(): void {
    for (;;) {
      const c = this.src[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i++;
      else if (c === "#" && /\s/.test(this.src[this.i - 1] ?? " ")) {
        while (this.i < this.src.length && this.src[this.i] !== "\n") this.i++;
      } else return;
    }
  }

  private parseNode(): unknown {
    this.ws();
    const c = this.src[this.i];
    if (c === undefined) throw new Incomplete();
    if (c === "[") return this.parseSeq();
    if (c === "{") return this.parseMap();
    if (c === '"' || c === "'") {
      const r = c === '"' ? parseDoubleQuoted(this.src, this.i) : parseSingleQuoted(this.src, this.i);
      if (!r) throw new Incomplete();
      this.i = r.end;
      return r.value;
    }
    if (c === "&" || c === "*" || c === "!") throw new Error("anchors, aliases and tags are not supported");
    return this.parsePlain();
  }

  private parsePlain(): unknown {
    const start = this.i;
    while (this.i < this.src.length) {
      const c = this.src[this.i]!;
      if (c === "," || c === "]" || c === "}" || c === "\n") break;
      if (c === ":" && /[\s,\]}]/.test(this.src[this.i + 1] ?? " ")) break;
      if (c === "#" && /\s/.test(this.src[this.i - 1] ?? "")) break;
      this.i++;
    }
    const text = this.src.slice(start, this.i).trim();
    return resolvePlainScalar(text);
  }

  private parseSeq(): unknown[] {
    this.i++; // [
    const out: unknown[] = [];
    for (;;) {
      this.ws();
      const c = this.src[this.i];
      if (c === undefined) throw new Incomplete();
      if (c === "]") {
        this.i++;
        return out;
      }
      out.push(this.parseNode());
      this.ws();
      const d = this.src[this.i];
      if (d === undefined) throw new Incomplete();
      if (d === ",") this.i++;
      else if (d !== "]") throw new Error(`expected "," or "]" in flow sequence`);
    }
  }

  private parseMap(): Record<string, unknown> {
    this.i++; // {
    const out: Record<string, unknown> = {};
    for (;;) {
      this.ws();
      const c = this.src[this.i];
      if (c === undefined) throw new Incomplete();
      if (c === "}") {
        this.i++;
        return out;
      }
      const key = this.parseNode();
      if (isPlainObject(key) || Array.isArray(key)) throw new Error("complex mapping keys are not supported");
      const k = key === null ? "" : String(key);
      this.ws();
      let value: unknown = null;
      if (this.src[this.i] === ":") {
        this.i++;
        this.ws();
        const n = this.src[this.i];
        if (n === undefined) throw new Incomplete();
        value = n === "," || n === "}" ? null : this.parseNode();
      }
      if (Object.prototype.hasOwnProperty.call(out, k)) throw new Error(`duplicate key "${k}"`);
      Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true });
      this.ws();
      const d = this.src[this.i];
      if (d === undefined) throw new Incomplete();
      if (d === ",") this.i++;
      else if (d !== "}") throw new Error(`expected "," or "}" in flow mapping`);
    }
  }
}

/** Parses a YAML document (subset). Throws `YamlError` on invalid input. */
export function parseYaml(src: string): YamlParseResult {
  const p = new Parser(src);
  const value = p.parseDocument();
  return { value, warnings: p.warnings };
}
