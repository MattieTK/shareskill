import { describe, expect, it } from "vitest";
import { packBundle, sha256Hex, validateBundle, validateFiles, type BundleInputFile } from "../src/index.ts";
import { enc, PNG_1PX, rawTgz, rnd, SKILL_MD } from "./helpers.ts";

const files = (overrides: Partial<Record<string, string | Uint8Array>> = {}, exec: string[] = []): BundleInputFile[] => {
  const base: Record<string, string | Uint8Array> = {
    "SKILL.md": SKILL_MD,
    "references/REFERENCE.md": "# Reference\n",
    "scripts/run.sh": "#!/bin/sh\necho ok\n",
    "assets/pixel.png": PNG_1PX,
    ...overrides,
  };
  return Object.entries(base)
    .filter(([, v]) => v !== undefined)
    .map(([path, v]) => ({
      path,
      data: typeof v === "string" ? enc.encode(v) : v!,
      executable: exec.includes(path),
    }));
};

describe("validateBundle", () => {
  it("accepts a valid bundle and returns metadata", async () => {
    const bytes = await packBundle(files({}, ["scripts/run.sh"]));
    const r = await validateBundle(bytes, { expectedName: "demo-skill" });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.findings).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.skill).toEqual({
      name: "demo-skill",
      description: "Demonstrates the bundle format. Use when testing shareskill bundles.",
      frontmatter: {
        name: "demo-skill",
        description: "Demonstrates the bundle format. Use when testing shareskill bundles.",
      },
    });
    expect(r.sha256).toBe(await sha256Hex(bytes));
    expect(r.sizeBytes).toBe(bytes.length);
    expect(r.fileCount).toBe(4);
    expect(r.manifest.map((m) => m.path)).toEqual(["SKILL.md", "assets/pixel.png", "references/REFERENCE.md", "scripts/run.sh"]);
    expect(r.flags).toEqual({ executables: ["scripts/run.sh"] });
    expect(r.skillMd).toBe(SKILL_MD);
  });

  it("reports allowed-tools in flags", async () => {
    const md = SKILL_MD.replace("---\n\n#", "allowed-tools: Bash(git:*) Read\n---\n\n#");
    const r = await validateBundle(await packBundle(files({ "SKILL.md": md })));
    expect(r.flags.allowedTools).toBe("Bash(git:*) Read");
    expect(r.ok).toBe(true);
  });

  it("requires SKILL.md at the root", async () => {
    const nested = files({ "SKILL.md": undefined as unknown as string }).filter((f) => f.path !== "SKILL.md");
    nested.push({ path: "demo-skill/SKILL.md", data: enc.encode(SKILL_MD) });
    const r = await validateBundle(await packBundle(nested));
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.code)).toEqual(["skill_md_missing"]);
    expect(r.errors[0]!.message).toMatch(/root/);

    const lower = files().map((f) => (f.path === "SKILL.md" ? { ...f, path: "skill.md" } : f));
    const r2 = await validateBundle(await packBundle(lower));
    expect(r2.errors[0]!.message).toMatch(/exactly "SKILL.md"/);
  });

  it("reports frontmatter errors with SKILL.md# paths and name mismatch", async () => {
    const md = "---\nname: Bad_Name\ndescription: ok enough description here\nextra: 1\n---\nbody\n";
    const r = await validateBundle(await packBundle(files({ "SKILL.md": md })), { expectedName: "demo-skill" });
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => [e.code, e.path])).toEqual([
      ["name_charset", "SKILL.md#name"],
      ["name_mismatch", "SKILL.md#name"],
    ]);
    expect(r.warnings.map((w) => [w.code, w.path])).toEqual([["unknown_field", "SKILL.md#extra"]]);
    expect(r.skill?.name).toBe("Bad_Name");
  });

  it("reports YAML errors without throwing", async () => {
    const r = await validateBundle(await packBundle(files({ "SKILL.md": "---\nname: [unclosed\n---\n" })));
    expect(r.errors.map((e) => e.code)).toEqual(["yaml_parse_error"]);
    expect(r.errors[0]!.path).toBe("SKILL.md");
    expect(r.skill).toBeNull();
  });

  it("returns bundle errors instead of throwing", async () => {
    const r = await validateBundle(await rawTgz([{ name: "SKILL.md", data: SKILL_MD }, { name: "../evil.md", data: "x" }]));
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.code)).toEqual(["bundle_path_traversal"]);
    expect(r.manifest).toEqual([]);
    const r2 = await validateBundle(enc.encode("garbage"));
    expect(r2.errors.map((e) => e.code)).toEqual(["bundle_not_gzip"]);
  });

  it("blocks on secret findings and separates suppressed ones", async () => {
    const tok = "gh" + "p_" + rnd(36);
    const r = await validateBundle(
      await packBundle(
        files({
          "scripts/run.sh": `#!/bin/sh\nexport GH=${tok}\n`,
          "references/REFERENCE.md": `example: ${tok} <!-- shareskill:allow-secret -->\n`,
        }),
      ),
    );
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => [f.rule, f.path, f.line])).toEqual([["github-token", "scripts/run.sh", 2]]);
    expect(r.suppressed.map((f) => f.path)).toEqual(["references/REFERENCE.md"]);
    expect(JSON.stringify({ ...r, files: undefined, skillMd: undefined })).not.toContain(tok);
  });

  it("applies extra patterns and limits", async () => {
    const r = await validateBundle(await packBundle(files({ "references/x.md": "id acme_" + rnd(20, "abcdefghijklmnopqrstuvwxyz0123456789") })), {
      extraPatterns: [{ id: "acme", regex: "acme_[a-z0-9]{20}", description: "ACME token" }],
    });
    expect(r.findings.map((f) => f.rule)).toEqual(["custom:acme"]);
    const r2 = await validateBundle(await packBundle(files()), { limits: { maxFiles: 2 } });
    expect(r2.errors.map((e) => e.code)).toEqual(["bundle_too_many_files"]);
  });

  it("warns about broken relative links in SKILL.md", async () => {
    const md = SKILL_MD + "\nAlso [missing](references/MISSING.md), [web](https://example.com), [anchor](#x), [dir](scripts/).\n";
    const r = await validateBundle(await packBundle(files({ "SKILL.md": md })));
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toEqual(["broken_reference"]);
    expect(r.warnings[0]!.message).toContain("references/MISSING.md");
  });
});

describe("validateFiles", () => {
  it("packs deterministically then validates", async () => {
    const r = await validateFiles(files());
    expect(r.ok).toBe(true);
    expect(r.sha256).toBe(await sha256Hex(r.bundle));
    const again = await validateFiles([...files()].reverse());
    expect(again.sha256).toBe(r.sha256);
  });

  it("rejects bad inline paths", async () => {
    const r = await validateFiles([...files(), { path: "../escape.md", data: enc.encode("x") }]);
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.code)).toEqual(["bundle_path_traversal"]);
    const dup = await validateFiles([...files(), { path: "SKILL.md", data: enc.encode(SKILL_MD) }]);
    expect(dup.errors.map((e) => e.code)).toEqual(["bundle_duplicate_path"]);
  });
});
