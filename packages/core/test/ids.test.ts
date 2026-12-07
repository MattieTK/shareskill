import { describe, expect, it } from "vitest";
import {
  emailDomain,
  formatSkillId,
  handleFromEmail,
  handleWithSuffix,
  isValidHandle,
  isValidSkillName,
  normalizeEmail,
  parseSkillId,
} from "../src/index.ts";

describe("ids", () => {
  it("parses and formats skill ids", () => {
    expect(parseSkillId("@jane-doe/pdf-tools")).toEqual({ namespace: "jane-doe", name: "pdf-tools" });
    expect(parseSkillId("jane-doe/pdf-tools")).toEqual({ namespace: "jane-doe", name: "pdf-tools" });
    expect(parseSkillId(" @a/b ")).toEqual({ namespace: "a", name: "b" });
    for (const bad of ["@jane", "@Jane/x", "@jane/Bad", "@jane/a--b", "@jane/x/y", "@/x", "@jane/", "@ja ne/x", "@jane/-x"]) {
      expect(parseSkillId(bad), bad).toBeNull();
    }
    expect(formatSkillId("jane-doe", "pdf-tools")).toBe("@jane-doe/pdf-tools");
    expect(formatSkillId("@jane-doe", "pdf-tools")).toBe("@jane-doe/pdf-tools");
  });

  it("validates names and handles", () => {
    expect(isValidSkillName("pdf-processing")).toBe(true);
    expect(isValidSkillName("a".repeat(64))).toBe(true);
    expect(isValidSkillName("a".repeat(65))).toBe(false);
    expect(isValidSkillName("PDF")).toBe(false);
    expect(isValidHandle("jane-doe-2")).toBe(true);
    expect(isValidHandle("--")).toBe(true);
    expect(isValidHandle("Jane")).toBe(false);
    expect(isValidHandle("")).toBe(false);
  });

  it("derives handles from emails (SPEC §4)", () => {
    expect(normalizeEmail("  Jane.Doe@Example.COM ")).toBe("jane.doe@example.com");
    expect(handleFromEmail("Jane.Doe+tag@example.com")).toBe("jane-doe-tag");
    expect(handleFromEmail("o'brien@example.com")).toBe("o-brien");
    expect(handleWithSuffix("jane-doe", 1)).toBe("jane-doe");
    expect(handleWithSuffix("jane-doe", 2)).toBe("jane-doe-2");
    expect(emailDomain("Jane@Example.com")).toBe("example.com");
    expect(emailDomain("nope")).toBeNull();
  });
});

describe("handle length (one limit everywhere)", () => {
  it("allows handles up to HANDLE_MAX_LENGTH (64, the D1 column limit)", async () => {
    const { HANDLE_MAX_LENGTH, HANDLE_BASE_MAX_LENGTH, parseSkillId } = await import("../src/ids.ts");
    expect(HANDLE_MAX_LENGTH).toBe(64);
    expect(isValidHandle("a".repeat(64))).toBe(true);
    expect(isValidHandle("a".repeat(65))).toBe(false);
    expect(parseSkillId(`@${"a".repeat(64)}/x`)).not.toBeNull();
    expect(parseSkillId(`@${"a".repeat(65)}/x`)).toBeNull();
    // Base handles leave room for a collision suffix.
    const base = handleFromEmail(`${"b".repeat(70)}@example.com`);
    expect(base).toHaveLength(HANDLE_BASE_MAX_LENGTH);
    expect(isValidHandle(handleWithSuffix(base, 123456))).toBe(true);
  });
});
