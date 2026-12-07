/**
 * Server placeholders in text we ship (the shareskill skill,
 * `skills/shareskill/SKILL.md`, and the onboarding guides; docs/SPEC.md §15):
 *   {{ORIGIN}}   the shareskill origin, e.g. https://shareskill.example.com
 *   {{MCP_URL}}  {{ORIGIN}}/mcp
 *   {{HOST}}     the hostname of {{ORIGIN}}
 *
 * Same rules as `fillPlaceholders` in worker/src/web/onboarding/clients.ts.
 * Only the origin of `origin` is used (any path is dropped). Throws a
 * TypeError if `origin` is not an absolute URL.
 */
export function fillPlaceholders(text: string, origin: string): string {
  const url = new URL(origin);
  return text
    .replaceAll("{{MCP_URL}}", `${url.origin}/mcp`)
    .replaceAll("{{ORIGIN}}", url.origin)
    .replaceAll("{{HOST}}", url.hostname);
}

/** Placeholders (`{{NAME}}`) still present in `text`, in order of first appearance. */
export function unfilledPlaceholders(text: string): string[] {
  return [...new Set(text.match(/\{\{[A-Z_]+\}\}/g) ?? [])];
}
