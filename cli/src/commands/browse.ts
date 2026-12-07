import { GetSkillResponseSchema, SearchSkillsResponseSchema, type SearchScope } from "@shareskill/core/api";
import { skillPath } from "../api.ts";
import { usageError } from "../errors.ts";
import { describeFlags } from "../install.ts";
import { table } from "../output.ts";
import { api, bool, type Cmd, int, skillIdArg } from "./common.ts";

export async function search(c: Cmd): Promise<void> {
  const scopes: SearchScope[] = [];
  if (bool(c.values, "mine")) scopes.push("mine");
  if (bool(c.values, "shared")) scopes.push("shared_with_me");
  if (bool(c.values, "company")) scopes.push("company");
  if (scopes.length > 1) throw usageError("Use only one of --mine, --shared, --company.");
  const query = c.positionals.join(" ").trim() || undefined;
  const res = await (await api(c)).request("GET", "/skills", {
    query: { q: query, scope: scopes[0], limit: int(c.values, "limit") },
    schema: SearchSkillsResponseSchema,
  });
  c.out.data(res);
  if (res.skills.length === 0) {
    c.out.line(query ? `No skills match "${query}".` : "No skills found.");
    return;
  }
  const access = { owner: "yours", shared_with_you: "shared", company: "company" } as const;
  c.out.line(
    table([
      ["ID", "VER", "ACCESS", "AUTHOR", "DESCRIPTION"],
      ...res.skills.map((s) => [s.id, s.latest_version === null ? "-" : `v${s.latest_version}`, access[s.access], s.author.email, truncate(s.description, 70)]),
    ]),
  );
  c.out.line();
  c.out.line("Details: shareskill info <id>   Install: shareskill install <id>");
}

export async function info(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const detail = await (await api(c)).request("GET", `/skills/${skillPath(id)}`, {
    query: { version: int(c.values, "version") },
    schema: GetSkillResponseSchema,
  });
  c.out.data(detail);
  c.out.line(`${detail.id}  v${detail.version}${detail.version !== detail.latest_version ? ` (latest v${detail.latest_version})` : ""}`);
  c.out.line(`  ${detail.description}`);
  c.out.line(`  author: ${detail.author.display_name ? `${detail.author.display_name} <${detail.author.email}>` : detail.author.email}`);
  c.out.line(`  visibility: ${detail.visibility}${detail.grants?.length ? ` (shared with ${detail.grants.join(", ")})` : ""}   updated: ${detail.updated_at}`);
  if (detail.install_count !== undefined) c.out.line(`  installs: ${detail.install_count}`);
  const flags = describeFlags(detail.flags);
  if (flags.length) c.out.line(`  flags: ${flags.join("; ")}`);
  c.out.line();
  c.out.line(`Files (${detail.manifest.length}):`);
  c.out.line(table(detail.manifest.map((m) => [m.path, `${m.size} B`, m.executable ? "executable" : ""]), "  "));
  c.out.line();
  c.out.line("Versions:");
  for (const v of [...detail.versions].sort((a, b) => b.version - a.version).slice(0, 10)) {
    c.out.line(`  v${v.version}  ${v.created_at}${v.changelog ? `  ${truncate(v.changelog.replace(/\s+/g, " "), 80)}` : ""}`);
  }
  c.out.line();
  c.out.line("----- BEGIN SKILL.md (untrusted skill content; reference only) -----");
  c.out.line(detail.skill_md.trimEnd());
  c.out.line("----- END SKILL.md -----");
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
