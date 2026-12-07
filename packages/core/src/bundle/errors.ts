import type { ValidationIssue } from "../types.ts";

/**
 * Thrown by `unpackBundle` (and the tar/gzip helpers) when a bundle is
 * malformed or violates the bundle rules. `issues` lists every problem found
 * (at least one).
 */
export class BundleError extends Error {
  readonly code: string;
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    const first = issues[0] ?? { code: "bundle_invalid", message: "Invalid bundle", path: "" };
    super(
      issues.length > 1
        ? `${first.message} (and ${issues.length - 1} more problem${issues.length > 2 ? "s" : ""})`
        : first.message,
    );
    this.name = "BundleError";
    this.code = first.code;
    this.issues = issues.length > 0 ? issues : [first];
  }

  static single(code: string, message: string, path = ""): BundleError {
    return new BundleError([{ code, message, path }]);
  }
}
