import { describe, expect, it } from "vitest";
import {
  allowedToolsString,
  parseSkillMd,
  parseYaml,
  validateFrontmatter,
  validateSkillMd,
  YamlError,
} from "../src/index.ts";

const y = (src: string) => parseYaml(src).value;
const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe("parseYaml", () => {
  it("parses scalars with core-schema resolution", () => {
    expect(
      y(`a: hello world
b: 42
c: 1.0
d: true
e: ~
f: null
g:
h: "quoted: value # not a comment"
i: 'it''s'
j: plain # trailing comment
k: -0.5e3
l: 0x1F
m: 2024-01-01
n: https://example.com/a#b`),
    ).toEqual({
      a: "hello world",
      b: 42,
      c: 1,
      d: true,
      e: null,
      f: null,
      g: null,
      h: "quoted: value # not a comment",
      i: "it's",
      j: "plain",
      k: -500,
      l: 31,
      m: "2024-01-01",
      n: "https://example.com/a#b",
    });
  });

  it("parses double-quoted escapes and multi-line quoted strings", () => {
    expect(y(String.raw`a: "tab\there\nnew \"q\" \u00e9 \x41 \\"`)).toEqual({ a: 'tab\there\nnew "q" é A \\' });
    expect(y(`a: "first
  second

  third"`)).toEqual({ a: "first second\nthird" });
    expect(y(`a: 'one
  two'`)).toEqual({ a: "one two" });
    expect(y(`a: "joined\\
  here"`)).toEqual({ a: "joinedhere" });
  });

  it("parses literal and folded block scalars with chomping", () => {
    const src = `lit: |
  line one
    indented
  line three

fold: >
  folded
  text

  para two
strip: |-
  no newline
keep: |+
  kept

next: x`;
    expect(y(src)).toEqual({
      lit: "line one\n  indented\nline three\n",
      fold: "folded text\npara two\n",
      strip: "no newline",
      keep: "kept\n\n",
      next: "x",
    });
    expect(y("a: >-\n  Extracts text.\n  Use when needed.\n")).toEqual({ a: "Extracts text. Use when needed." });
    expect(y("a: |2\n    two extra\n  base\n")).toEqual({ a: "  two extra\nbase\n" });
  });

  it("parses multi-line plain scalars", () => {
    expect(y("description: A long\n  description that\n  wraps\nname: x")).toEqual({
      description: "A long description that wraps",
      name: "x",
    });
  });

  it("parses nested mappings, sequences and flow collections", () => {
    expect(
      y(`metadata:
  author: example-org
  version: "1.0"
  nested:
    deep: yes
list:
  - a
  - "b"
  - c: 1
    d: 2
  -
    - inner
same-indent:
- x
- y
flow: [Read, "Bash(git:*)", 3]
map: {a: 1, b: [x, y], c: "z"}
multi: [
  one,
  two
]
empty-list: []
empty-map: {}`),
    ).toEqual({
      metadata: { author: "example-org", version: "1.0", nested: { deep: "yes" } },
      list: ["a", "b", { c: 1, d: 2 }, ["inner"]],
      "same-indent": ["x", "y"],
      flow: ["Read", "Bash(git:*)", 3],
      map: { a: 1, b: ["x", "y"], c: "z" },
      multi: ["one", "two"],
      "empty-list": [],
      "empty-map": {},
    });
  });

  it("handles comments, blank lines and CRLF", () => {
    expect(y("# leading\r\na: 1\r\n\r\n  # indented comment\r\nb: two\r\n")).toEqual({ a: 1, b: "two" });
  });

  it("is lenient about unquoted ': ' in values but warns", () => {
    const r = parseYaml("description: Use when: the user asks");
    expect(r.value).toEqual({ description: "Use when: the user asks" });
    expect(r.warnings).toHaveLength(1);
  });

  it("does not pollute prototypes", () => {
    const v = y("__proto__:\n  polluted: yes") as Record<string, unknown>;
    expect(Object.hasOwn(v, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    ["duplicate keys", "a: 1\na: 2"],
    ["bad indentation", "a: 1\n   b: 2"],
    ["unterminated double quote", 'a: "open'],
    ["unterminated single quote", "a: 'open"],
    ["unterminated flow", "a: [1, 2"],
    ["anchors", "a: &x 1"],
    ["aliases", "a: *x"],
    ["tags", "a: !!str 1"],
    ["tabs", "a:\n\tb: 1"],
    ["text after quoted", 'a: "x" y'],
    ["not key value", "just text"],
    ["reserved indicator", "a: @foo"],
    ["bad escape", String.raw`a: "\q"`],
    ["multiple documents", "a: 1\n---\nb: 2"],
  ])("rejects %s", (_name, src) => {
    expect(() => parseYaml(src)).toThrow(YamlError);
  });
});

describe("parseSkillMd", () => {
  it("splits frontmatter and body", () => {
    const r = parseSkillMd("---\nname: x\ndescription: y\n---\n# Body\n");
    expect(r.errors).toEqual([]);
    expect(r.frontmatter).toEqual({ name: "x", description: "y" });
    expect(r.raw).toBe("name: x\ndescription: y");
    expect(r.body).toBe("# Body\n");
  });

  it("handles BOM and CRLF", () => {
    const r = parseSkillMd("\uFEFF---\r\nname: x\r\n---\r\nbody");
    expect(r.frontmatter).toEqual({ name: "x" });
    expect(r.body).toBe("body");
  });

  it("returns YAML errors as validation errors, never throws", () => {
    const r = parseSkillMd("---\nname: x\nname: y\n---\n");
    expect(r.frontmatter).toBeNull();
    expect(codes(r.errors)).toEqual(["yaml_parse_error"]);
    expect(r.errors[0]!.message).toMatch(/line 3/);
  });

  it("reports missing, unterminated and non-mapping frontmatter", () => {
    expect(codes(parseSkillMd("# no frontmatter").errors)).toEqual(["frontmatter_missing"]);
    expect(codes(parseSkillMd("---\nname: x\n").errors)).toEqual(["frontmatter_unterminated"]);
    expect(codes(parseSkillMd("---\n- a\n---\n").errors)).toEqual(["frontmatter_not_mapping"]);
    expect(parseSkillMd("---\n---\nbody").frontmatter).toEqual({});
  });
});

describe("validateFrontmatter", () => {
  const valid = { name: "pdf-processing", description: "Extract PDF text, fill forms, merge files. Use when handling PDFs." };

  it("accepts the spec examples", () => {
    expect(validateFrontmatter(valid)).toEqual({ errors: [], warnings: [] });
    expect(
      validateFrontmatter({
        ...valid,
        license: "Apache-2.0",
        compatibility: "Requires git, docker, jq, and access to the internet",
        metadata: { author: "example-org", version: "1.0" },
        "allowed-tools": "Bash(git:*) Bash(jq:*) Read",
      }),
    ).toEqual({ errors: [], warnings: [] });
  });

  it.each([
    ["PDF-Processing", "name_charset"],
    ["-pdf", "name_hyphen_edge"],
    ["pdf-", "name_hyphen_edge"],
    ["pdf--processing", "name_consecutive_hyphens"],
    ["a".repeat(65), "name_length"],
    ["", "name_length"],
    ["pdf_processing", "name_charset"],
    ["café", "name_charset"],
  ])("rejects name %j (%s)", (name, code) => {
    expect(codes(validateFrontmatter({ ...valid, name }).errors)).toContain(code);
  });

  it("accepts a 64-char name and checks expectedName", () => {
    expect(validateFrontmatter({ ...valid, name: "a".repeat(64) }).errors).toEqual([]);
    const r = validateFrontmatter(valid, { expectedName: "other-name" });
    expect(codes(r.errors)).toEqual(["name_mismatch"]);
    expect(r.errors[0]!.path).toBe("name");
  });

  it("requires name and description with correct types", () => {
    expect(codes(validateFrontmatter({}).errors)).toEqual(["name_missing", "description_missing"]);
    expect(codes(validateFrontmatter({ name: 5, description: ["x"] }).errors)).toEqual(["name_type", "description_type"]);
    expect(codes(validateFrontmatter({ ...valid, description: "   " }).errors)).toEqual(["description_empty"]);
    expect(codes(validateFrontmatter({ ...valid, description: "x".repeat(1025) }).errors)).toEqual(["description_length"]);
    expect(validateFrontmatter({ ...valid, description: "x".repeat(1024) }).errors).toEqual([]);
  });

  it("validates optional fields", () => {
    expect(codes(validateFrontmatter({ ...valid, license: 3 }).errors)).toEqual(["license_type"]);
    expect(codes(validateFrontmatter({ ...valid, compatibility: "x".repeat(501) }).errors)).toEqual(["compatibility_length"]);
    expect(codes(validateFrontmatter({ ...valid, compatibility: "" }).errors)).toEqual(["compatibility_length"]);
    expect(codes(validateFrontmatter({ ...valid, compatibility: 1 }).errors)).toEqual(["compatibility_type"]);
    expect(codes(validateFrontmatter({ ...valid, metadata: "x" }).errors)).toEqual(["metadata_type"]);
    const md = validateFrontmatter({ ...valid, metadata: { version: 1.0, nested: { a: 1 } } });
    expect(codes(md.errors)).toEqual(["metadata_value_type"]);
    expect(md.errors[0]!.path).toBe("metadata.nested");
    expect(codes(md.warnings)).toEqual(["metadata_value_not_string"]);
    expect(codes(validateFrontmatter({ ...valid, "allowed-tools": 3 }).errors)).toEqual(["allowed_tools_type"]);
    expect(codes(validateFrontmatter({ ...valid, "allowed-tools": ["Read", "Bash"] }).warnings)).toEqual(["allowed_tools_list"]);
  });

  it("warns on unknown keys and client-specific pitfalls", () => {
    const r = validateFrontmatter({ ...valid, model: "x", version: 2 });
    expect(r.errors).toEqual([]);
    expect(codes(r.warnings)).toEqual(["unknown_field", "unknown_field"]);
    expect(r.warnings.map((w) => w.path)).toEqual(["model", "version"]);
    expect(codes(validateFrontmatter({ ...valid, name: "claude-helper" }).warnings)).toContain("name_reserved_word");
    expect(codes(validateFrontmatter({ ...valid, description: "Use <b>bold</b> descriptions please" }).warnings)).toContain("description_xml_tags");
    expect(codes(validateFrontmatter({ ...valid, description: "Helps with PDFs." }).warnings)).toContain("description_short");
  });

  it("rejects non-mapping frontmatter", () => {
    expect(codes(validateFrontmatter(null).errors)).toEqual(["frontmatter_not_mapping"]);
    expect(codes(validateFrontmatter([1]).errors)).toEqual(["frontmatter_not_mapping"]);
  });
});

describe("validateSkillMd", () => {
  it("validates a realistic SKILL.md with a folded description", () => {
    const text = `---
name: code-review
description: >-
  Reviews code changes for bugs and style issues.
  Use when the user asks for a review.
license: Proprietary. LICENSE.txt has complete terms
metadata:
  author: platform-team
  version: "1.2"
allowed-tools: Bash(git:*) Read
---

# Code review

Steps...
`;
    const r = validateSkillMd(text, { expectedName: "code-review" });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.parsed.frontmatter!.description).toBe(
      "Reviews code changes for bugs and style issues. Use when the user asks for a review.",
    );
    expect(allowedToolsString(r.parsed.frontmatter)).toBe("Bash(git:*) Read");
  });

  it("warns about long or empty bodies", () => {
    const fm = "---\nname: x\ndescription: Something descriptive enough to pass.\n---\n";
    expect(codes(validateSkillMd(fm).warnings)).toEqual(["body_empty"]);
    expect(codes(validateSkillMd(fm + "line\n".repeat(600)).warnings)).toEqual(["skill_md_long"]);
  });
});
