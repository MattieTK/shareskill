/**
 * A single validation problem. Used for bundle, frontmatter and package
 * validation alike.
 *
 * `path` is the location of the problem:
 * - bundle issues: the file path inside the bundle ("" for the whole bundle)
 * - `validateFrontmatter` / `parseSkillMd`: the frontmatter key path
 *   (e.g. `name`, `metadata.version`; "" for the whole frontmatter)
 * - `validateBundle` / `validateFiles`: frontmatter issues are reported as
 *   `SKILL.md#<key path>` (e.g. `SKILL.md#name`)
 */
export interface ValidationIssue {
  code: string;
  message: string;
  path: string;
}

export interface ValidationReport {
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}
