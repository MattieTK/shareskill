import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BundleError,
  DEFAULT_BUNDLE_LIMITS,
  STORED_BUNDLE_READ_LIMITS,
  buildManifest,
  decodeInlineFiles,
  gunzip,
  gzip,
  normalizeBundlePath,
  packBundle,
  readTar,
  sha256Hex,
  unpackBundle,
  type BundleInputFile,
} from "../src/index.ts";
import { enc, paxData, PNG_1PX, rawTgz, SKILL_MD, dec } from "./helpers.ts";

async function expectBundleError(p: Promise<unknown>, code: string): Promise<BundleError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BundleError);
    const be = e as BundleError;
    expect(be.issues.map((i) => i.code)).toContain(code);
    return be;
  }
  throw new Error(`expected BundleError ${code}`);
}

const basicFiles: BundleInputFile[] = [
  { path: "SKILL.md", data: enc.encode(SKILL_MD) },
  { path: "references/REFERENCE.md", data: enc.encode("# Ref\n") },
  { path: "scripts/run.sh", data: enc.encode("#!/bin/sh\necho hi\n"), executable: true },
  { path: "assets/pixel.png", data: PNG_1PX },
];

describe("sha256Hex", () => {
  it("hashes known vectors", async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256Hex(enc.encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("gzip", () => {
  it("round-trips", async () => {
    const data = enc.encode("hello ".repeat(1000));
    expect(dec.decode(await gunzip(await gzip(data)))).toBe("hello ".repeat(1000));
  });
  it("enforces an output cap (zip bomb)", async () => {
    const bomb = await gzip(new Uint8Array(10 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(100_000);
    await expectBundleError(gunzip(bomb, 1024 * 1024), "bundle_too_large_uncompressed");
  });
  it("rejects non-gzip and corrupt gzip", async () => {
    await expectBundleError(gunzip(enc.encode("plain")), "bundle_not_gzip");
    const good = await gzip(enc.encode("x".repeat(5000)));
    const bad = good.slice();
    bad.fill(0xaa, 10, 30);
    await expectBundleError(gunzip(bad), "bundle_gzip_invalid");
  });
});

describe("packBundle / unpackBundle", () => {
  it("round-trips files, executable bits and kinds", async () => {
    const bytes = await packBundle(basicFiles);
    const { files, skipped } = await unpackBundle(bytes);
    expect(skipped).toEqual([]);
    expect(files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "assets/pixel.png",
      "references/REFERENCE.md",
      "scripts/run.sh",
    ]);
    const run = files.find((f) => f.path === "scripts/run.sh")!;
    expect(run.executable).toBe(true);
    expect(run.kind).toBe("text");
    expect(dec.decode(run.data)).toContain("echo hi");
    expect(files.find((f) => f.path === "assets/pixel.png")!.kind).toBe("image");
    expect(files.find((f) => f.path === "SKILL.md")!.executable).toBe(false);
  });

  it("is deterministic regardless of input order", async () => {
    const a = await packBundle(basicFiles);
    const b = await packBundle([...basicFiles].reverse());
    expect(await sha256Hex(a)).toBe(await sha256Hex(b));
  });

  it("writes mtime 0, uid/gid 0 and sorted paths", async () => {
    const tar = await gunzip(await packBundle(basicFiles));
    const entries = readTar(tar);
    expect(entries.map((e) => e.path)).toEqual([...entries.map((e) => e.path)].sort());
    // mtime field (offset 136) is all zeros for the first header
    expect(dec.decode(tar.subarray(136, 147))).toBe("00000000000");
    expect(dec.decode(tar.subarray(108, 115))).toBe("0000000");
  });

  it("handles long and non-ASCII paths via pax headers", async () => {
    const long = `references/${"a".repeat(120)}/${"b".repeat(90)}/${"c".repeat(120)}.md`;
    const prefixable = `references/${"d".repeat(90)}/${"e".repeat(60)}.md`;
    const unicode = "references/naïve-日本語.md";
    const { files } = await unpackBundle(
      await packBundle([
        { path: "SKILL.md", data: enc.encode(SKILL_MD) },
        { path: long, data: enc.encode("long") },
        { path: prefixable, data: enc.encode("prefix") },
        { path: unicode, data: enc.encode("uni") },
      ]),
    );
    expect(files.map((f) => f.path).sort()).toEqual(["SKILL.md", long, prefixable, unicode].sort());
  });

  it("builds a sorted manifest", async () => {
    const manifest = await buildManifest(basicFiles);
    expect(manifest.map((m) => m.path)).toEqual([...manifest.map((m) => m.path)].sort());
    const run = manifest.find((m) => m.path === "scripts/run.sh")!;
    expect(run).toEqual({
      path: "scripts/run.sh",
      sha256: await sha256Hex(enc.encode("#!/bin/sh\necho hi\n")),
      size: 18,
      executable: true,
    });
  });
});

describe("unpackBundle rules", () => {
  const skill = { name: "SKILL.md", data: SKILL_MD };

  it("rejects symlinks, hardlinks, devices and FIFOs", async () => {
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "link", typeflag: "2", linkname: "/etc/passwd" }])), "bundle_symlink");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "hl.md", typeflag: "1", linkname: "SKILL.md" }])), "bundle_hardlink");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "dev", typeflag: "3" }])), "bundle_special_file");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "blk", typeflag: "4" }])), "bundle_special_file");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "fifo", typeflag: "6" }])), "bundle_special_file");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "sparse.md", typeflag: "S" }])), "bundle_unsupported_entry");
  });

  it("rejects absolute paths and traversal, including via pax and GNU long names", async () => {
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "/etc/x.md", data: "x" }])), "bundle_absolute_path");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "../x.md", data: "x" }])), "bundle_path_traversal");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "a/../../x.md", data: "x" }])), "bundle_path_traversal");
    await expectBundleError(
      unpackBundle(await rawTgz([skill, { name: "x.md", prefix: "..", data: "x" }])),
      "bundle_path_traversal",
    );
    await expectBundleError(
      unpackBundle(
        await rawTgz([
          skill,
          { name: "PaxHeader/x", typeflag: "x", data: paxData({ path: "../../evil.md" }) },
          { name: "innocent.md", data: "x" },
        ]),
      ),
      "bundle_path_traversal",
    );
    await expectBundleError(
      unpackBundle(
        await rawTgz([
          skill,
          { name: "././@LongLink", typeflag: "L", data: "/abs/evil.md\0" },
          { name: "innocent.md", data: "x" },
        ]),
      ),
      "bundle_absolute_path",
    );
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "a\\b.md", data: "x" }])), "bundle_invalid_path");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "C:/x.md", data: "x" }])), "bundle_invalid_path");
  });

  it("rejects duplicate paths (exact, normalized and case-insensitive)", async () => {
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "a.md", data: "1" }, { name: "a.md", data: "2" }])), "bundle_duplicate_path");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "a.md", data: "1" }, { name: "./a.md", data: "2" }])), "bundle_duplicate_path");
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "README.md", data: "1" }, { name: "readme.md", data: "2" }])), "bundle_duplicate_path");
  });

  it("rejects file/directory conflicts", async () => {
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "a", data: "#!/bin/sh\n" }, { name: "a/b.md", data: "2" }])), "bundle_path_conflict");
  });

  it("enforces count and size limits", async () => {
    const many = [skill, ...Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.md`, data: "x" }))];
    await expectBundleError(unpackBundle(await rawTgz(many), { maxFiles: 5 }), "bundle_too_many_files");
    await expectBundleError(
      unpackBundle(await rawTgz([skill, { name: "big.md", data: "x".repeat(2000) }]), { maxTextFileBytes: 1000 }),
      "bundle_file_too_large",
    );
    await expectBundleError(
      unpackBundle(
        await rawTgz([skill, { name: "a.md", data: "x".repeat(800) }, { name: "b.md", data: "x".repeat(800) }]),
        { maxUncompressedBytes: 1500 },
      ),
      "bundle_too_large_uncompressed",
    );
    const bytes = await rawTgz([skill]);
    await expectBundleError(unpackBundle(bytes, { maxCompressedBytes: bytes.length - 1 }), "bundle_too_large");
  });

  it("defaults to the MCP Skills extension's 16 MiB uncompressed limit; stored bundles read up to 20 MiB", async () => {
    expect(DEFAULT_BUNDLE_LIMITS.maxUncompressedBytes).toBe(16 * 1024 * 1024);
    expect(DEFAULT_BUNDLE_LIMITS.maxFiles).toBeLessThanOrEqual(512);
    const mib = "x".repeat(1024 * 1024);
    const files = [skill, ...Array.from({ length: 16 }, (_, i) => ({ name: `part-${i}.md`, data: mib }))];
    const bytes = await rawTgz(files);
    await expectBundleError(unpackBundle(bytes), "bundle_too_large_uncompressed");
    const read = await unpackBundle(bytes, STORED_BUNDLE_READ_LIMITS);
    expect(read.files).toHaveLength(17);
  });

  it("enforces the default 1 MiB text-file limit", async () => {
    const big = "x".repeat(1024 * 1024 + 1);
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "big.md", data: big }])), "bundle_file_too_large");
  });

  it("accepts any valid UTF-8 text file and rejects disallowed binary, key and .env files", async () => {
    const e = await expectBundleError(
      unpackBundle(
        await rawTgz([
          skill,
          { name: "tool.exe", data: "MZ" },
          { name: ".env", data: "A=1" },
          { name: ".env.local", data: "A=1" },
          { name: "certs/dev.pem", data: "-----BEGIN CERTIFICATE-----\n" },
        ]),
      ),
      "bundle_file_type",
    );
    expect(e.issues.map((i) => i.path).sort()).toEqual([".env", ".env.local", "certs/dev.pem", "tool.exe"]);
    expect(e.issues.find((i) => i.path === "tool.exe")!.message).toMatch(/\.exe extension is not allowed|not allowed/);
    const ok = await unpackBundle(
      await rawTgz([
        skill,
        { name: "LICENSE", data: "MIT" },
        { name: ".env.example", data: "TOKEN=<your-token>" },
        { name: "lean-gate-fixtures/lean-toolchain", data: "leanprover/lean4:v4.14.0\n" },
        { name: "lean-gate-fixtures/Main.lean", data: "def main : IO Unit := IO.println \"ok\"\n" },
        { name: "scripts/tool", data: "#!/usr/bin/env python3\nprint(1)\n", mode: 0o755 },
        { name: "diagram.svg", data: "<svg xmlns='http://www.w3.org/2000/svg'/>" },
      ]),
    );
    expect(ok.files.map((f) => f.path)).toContain("lean-gate-fixtures/lean-toolchain");
    expect(ok.files.map((f) => f.path)).toContain("lean-gate-fixtures/Main.lean");
    expect(ok.files.map((f) => f.path)).toContain("scripts/tool");
    expect(ok.files.find((f) => f.path === "scripts/tool")!.executable).toBe(true);
  });

  it("rejects images whose content does not match and non-UTF-8 text", async () => {
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: "x.png", data: "not a png" }])), "bundle_file_content_mismatch");
    await expectBundleError(
      unpackBundle(await rawTgz([skill, { name: "bin.md", data: new Uint8Array([0x68, 0x00, 0x69]) }])),
      "bundle_file_not_text",
    );
    await expectBundleError(
      unpackBundle(await rawTgz([skill, { name: "latin1.txt", data: new Uint8Array([0x63, 0x61, 0x66, 0xe9]) }])),
      "bundle_file_not_text",
    );
  });

  it("rejects version-control directories", async () => {
    await expectBundleError(unpackBundle(await rawTgz([skill, { name: ".git/config", data: "[core]" }])), "bundle_vcs_dir");
  });

  it("skips AppleDouble files, .DS_Store and pax metadata", async () => {
    const { files, skipped } = await unpackBundle(
      await rawTgz([
        { name: "PaxHeader/g", typeflag: "g", data: paxData({ comment: "global" }) },
        { name: "./", typeflag: "5" },
        { name: "./._SKILL.md", data: new Uint8Array([0, 5, 22, 7, 0, 2]) },
        { name: "PaxHeader/SKILL.md", typeflag: "x", data: paxData({ "LIBARCHIVE.xattr.com.apple.provenance": "AQ==", mtime: "1.5" }) },
        { name: "./SKILL.md", data: SKILL_MD },
        { name: "./.DS_Store", data: new Uint8Array([0, 0, 0, 1]) },
        { name: "__MACOSX/._x", data: "junk" },
      ]),
    );
    expect(files.map((f) => f.path)).toEqual(["SKILL.md"]);
    expect(skipped.sort()).toEqual([".DS_Store", "._SKILL.md", "__MACOSX/._x"]);
  });

  it("applies GNU long names and old GNU magic", async () => {
    const longName = `references/${"x".repeat(150)}.md`;
    const { files } = await unpackBundle(
      await rawTgz([
        { name: "SKILL.md", data: SKILL_MD, magic: "ustar  \0" },
        { name: "././@LongLink", typeflag: "L", data: `${longName}\0`, magic: "ustar  \0" },
        { name: longName.slice(0, 100), data: "long", magic: "ustar  \0" },
      ]),
    );
    expect(files.map((f) => f.path)).toEqual(["SKILL.md", longName]);
  });

  it("rejects corrupt archives", async () => {
    await expectBundleError(unpackBundle(await rawTgz([{ name: "SKILL.md", data: SKILL_MD, badChecksum: true }])), "bundle_tar_invalid");
    await expectBundleError(unpackBundle(await rawTgz([{ name: "SKILL.md", data: "abc", size: 4096 }], { terminate: false })), "bundle_tar_invalid");
    await expectBundleError(unpackBundle(enc.encode("not gzip")), "bundle_not_gzip");
  });

  it("reports multiple problems at once", async () => {
    const e = await expectBundleError(
      unpackBundle(await rawTgz([skill, { name: "../a.md", data: "x" }, { name: "b.exe", data: "x" }, { name: "l", typeflag: "2", linkname: "x" }])),
      "bundle_path_traversal",
    );
    expect(e.issues.length).toBe(3);
  });
});

describe("normalizeBundlePath", () => {
  it("normalizes and rejects", () => {
    expect(normalizeBundlePath("./a//b/./c.md")).toEqual({ ok: true, path: "a/b/c.md" });
    expect(normalizeBundlePath("./")).toEqual({ ok: true, path: "" });
    expect(normalizeBundlePath("/a").ok).toBe(false);
    expect(normalizeBundlePath("a/../b").ok).toBe(false);
    expect(normalizeBundlePath("a\u0001b").ok).toBe(false);
  });
});

describe("decodeInlineFiles", () => {
  it("decodes utf-8 and base64 content", () => {
    const files = decodeInlineFiles([
      { path: "SKILL.md", content: "hi" },
      { path: "a.png", content_base64: btoa("\x89PNG"), executable: false },
    ]);
    expect(dec.decode(files[0]!.data)).toBe("hi");
    expect(Array.from(files[1]!.data)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
  it("rejects both/neither and bad base64", () => {
    expect(() => decodeInlineFiles([{ path: "a" }])).toThrow(BundleError);
    expect(() => decodeInlineFiles([{ path: "a", content: "x", content_base64: "eA==" }])).toThrow(BundleError);
    expect(() => decodeInlineFiles([{ path: "a", content_base64: "!!!" }])).toThrow(BundleError);
  });
});

// ---------------------------------------------------------------------------
// Real `tar czf` output (bsdtar on macOS, GNU tar on Linux).
// ---------------------------------------------------------------------------

function which(cmd: string): boolean {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const hasTar = which("tar");
const tarFlavor = hasTar ? execFileSync("tar", ["--version"]).toString() : "";
const isBsdTar = /bsdtar/.test(tarFlavor);
const hasGtar = which("gtar");

describe.skipIf(!hasTar)(`system tar (${tarFlavor.split("\n")[0]})`, () => {
  const root = mkdtempSync(join(tmpdir(), "shareskill-core-test-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const longDir = `references/${"deep-".repeat(25)}dir`;
  const longFile = `${"long-file-name-".repeat(9)}end.md`;

  function makeSkillDir(name: string): string {
    const dir = join(root, name);
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, longDir), { recursive: true });
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), SKILL_MD.replace("demo-skill", name));
    writeFileSync(join(dir, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(dir, "scripts", "run.sh"), 0o755);
    writeFileSync(join(dir, longDir, longFile), "# deep\n");
    writeFileSync(join(dir, "references", "unicodé-ファイル.md"), "# unicode\n");
    writeFileSync(join(dir, "assets", "pixel.png"), PNG_1PX);
    writeFileSync(join(dir, ".DS_Store"), new Uint8Array([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]));
    return dir;
  }

  const expected = (name: string) =>
    [
      "SKILL.md",
      "assets/pixel.png",
      `${longDir}/${longFile}`,
      "references/unicodé-ファイル.md",
      "scripts/run.sh",
    ].sort();

  async function check(tgzPath: string, name: string) {
    const { files, skipped } = await unpackBundle(new Uint8Array(readFileSync(tgzPath)));
    expect(files.map((f) => f.path).sort()).toEqual(expected(name));
    expect(files.find((f) => f.path === "scripts/run.sh")!.executable).toBe(true);
    expect(files.find((f) => f.path === "SKILL.md")!.executable).toBe(false);
    expect(skipped).toContain(".DS_Store");
    return { files, skipped };
  }

  it("unpacks `tar czf out.tgz -C dir .`", async () => {
    const dir = makeSkillDir("plain-tar");
    const out = join(root, "plain.tgz");
    execFileSync("tar", ["czf", out, "-C", dir, "."]);
    await check(out, "plain-tar");
  });

  it("unpacks `tar czf out.tgz -C dir SKILL.md scripts …` (no ./ prefix)", async () => {
    const dir = makeSkillDir("explicit-tar");
    const out = join(root, "explicit.tgz");
    execFileSync("tar", ["czf", out, "-C", dir, "SKILL.md", "scripts", "references", "assets", ".DS_Store"]);
    await check(out, "explicit-tar");
  });

  it.skipIf(!isBsdTar)("skips macOS AppleDouble files produced from extended attributes", async () => {
    const dir = makeSkillDir("xattr-tar");
    try {
      execFileSync("xattr", ["-w", "com.example.shareskill", "test", join(dir, "SKILL.md")]);
    } catch {
      return; // no xattr tool
    }
    const out = join(root, "xattr.tgz");
    const env = { ...process.env };
    delete env.COPYFILE_DISABLE; // any value (even "") disables AppleDouble output
    execFileSync("tar", ["czf", out, "-C", dir, "."], { env });
    const { skipped } = await check(out, "xattr-tar");
    // bsdtar on macOS writes the xattrs as a ._SKILL.md AppleDouble entry.
    expect(skipped).toContain("._SKILL.md");
  });

  for (const format of isBsdTar ? ["ustar", "pax", "gnutar", "paxr"] : ["ustar", "pax", "gnu", "oldgnu"]) {
    it(`unpacks --format ${format}`, async () => {
      const name = `fmt-${format}`;
      const dir = makeSkillDir(name);
      const out = join(root, `${format}.tgz`);
      if (format === "ustar") {
        // ustar cannot represent the long path; use a shallow tree.
        rmSync(join(dir, "references", longDir.split("/")[1]!), { recursive: true });
        execFileSync("tar", ["--format", format, "-czf", out, "-C", dir, "."]);
        const { files } = await unpackBundle(new Uint8Array(readFileSync(out)));
        expect(files.map((f) => f.path)).toContain("scripts/run.sh");
        return;
      }
      execFileSync("tar", ["--format", format, "-czf", out, "-C", dir, "."]);
      await check(out, name);
    });
  }

  it.skipIf(!hasGtar)("unpacks GNU tar output (gtar)", async () => {
    const dir = makeSkillDir("gnu-tar");
    const out = join(root, "gtar.tgz");
    execFileSync("gtar", ["czf", out, "-C", dir, "."]);
    await check(out, "gnu-tar");
  });

  it("rejects symlinks created by tar", async () => {
    const dir = makeSkillDir("symlink-tar");
    symlinkSync("/etc/hosts", join(dir, "references", "hosts.md"));
    const out = join(root, "symlink.tgz");
    execFileSync("tar", ["czf", out, "-C", dir, "."]);
    await expectBundleError(unpackBundle(new Uint8Array(readFileSync(out))), "bundle_symlink");
  });

  it("produces bundles that system tar can extract", async () => {
    const out = join(root, "ours.tgz");
    const long = `references/${"z".repeat(130)}/${"y".repeat(120)}.md`;
    writeFileSync(out, await packBundle([...basicFiles, { path: long, data: enc.encode("long") }]));
    const dest = join(root, "extract");
    mkdirSync(dest);
    execFileSync("tar", ["xzf", out, "-C", dest]);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe(SKILL_MD);
    expect(readFileSync(join(dest, long), "utf8")).toBe("long");
    const listing = execFileSync("tar", ["tvzf", out]).toString();
    expect(listing).toMatch(/-rwxr-xr-x.*scripts\/run\.sh/);
  });
});
