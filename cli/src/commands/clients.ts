import { parseClientList, projectRoot, resolveClients, overrideEnvName } from "../clients/index.ts";
import { loadConfig } from "../config.ts";
import { usageError } from "../errors.ts";
import { hookInstalled, installHook, uninstallHook, type HookChange } from "../hooks.ts";
import { type Cmd, list } from "./common.ts";
import { tildify } from "./install.ts";

export async function clients(c: Cmd): Promise<void> {
  const cfg = await loadConfig(c.ctx);
  const resolved = await resolveClients(c.ctx, cfg);
  const root = await projectRoot(c.ctx);
  const rows = await Promise.all(
    resolved.map(async (r) => ({
      id: r.id,
      name: r.displayName,
      detected: r.detected,
      detected_by: r.detectedBy,
      disabled: r.disabled,
      user_dir: r.userDir,
      project_dir: r.projectDir,
      also_reads: { user: r.userReads.filter((d) => d !== r.userDir), project: r.projectReads.filter((d) => d !== r.projectDir) },
      overridden: r.overridden,
      override_env: { user: overrideEnvName(r.id, "USER"), project: overrideEnvName(r.id, "PROJECT") },
      hook: { kind: r.hook.kind, file: r.hook.file, installed: await hookInstalled(r), note: r.hook.note },
      sources: r.def.sources,
    })),
  );
  c.out.data({ project_root: root, clients: rows, chatgpt: "no local install (use the MCP connector's use_skill_in_chat)" });
  for (const r of rows) {
    const status = r.disabled ? "disabled in config" : r.detected ? `detected (${r.detected_by.map((d) => tildify(c.ctx, d.replace(/^(binary|config dir) /, ""))).join(", ")})` : "not detected";
    c.out.line(`${r.name} [${r.id}]: ${status}`);
    c.out.line(`  user skills:    ${tildify(c.ctx, r.user_dir)}${r.overridden.userDir ? ` (overridden via ${r.overridden.userDir})` : ""}`);
    c.out.line(`  project skills: ${r.project_dir}${r.overridden.projectDir ? ` (overridden via ${r.overridden.projectDir})` : ""}`);
    const reads = [...r.also_reads.user.map((d) => tildify(c.ctx, d)), ...r.also_reads.project];
    if (reads.length) c.out.line(`  also reads:     ${reads.join(", ")}`);
    c.out.line(`  session hook:   ${tildify(c.ctx, r.hook.file)} (${r.hook.installed ? "installed" : "not installed"})`);
  }
  c.out.line();
  c.out.line("ChatGPT: no local install; use the skillshare MCP connector there.");
  c.out.line("Override a directory with e.g. SKILLSHARE_CODEX_USER_DIR, or `clients` in ~/.skillshare/config.json.");
}

export async function hooks(c: Cmd): Promise<number> {
  const action = c.positionals[0];
  if (action !== "install" && action !== "uninstall") throw usageError("Usage: skillshare hooks install|uninstall [--client <c>…]");
  const cfg = await loadConfig(c.ctx);
  const all = await resolveClients(c.ctx, cfg);
  const only = parseClientList(list(c.values, "client"));
  // install: explicit clients, else detected ones; uninstall: explicit, else all (removing is always safe).
  const targets = only ? all.filter((r) => only.includes(r.id)) : action === "install" ? all.filter((r) => r.detected) : all;
  if (targets.length === 0) throw usageError("No clients detected.", "Pass --client claude-code|codex|opencode|pi.");
  const changes: HookChange[] = [];
  for (const t of targets) {
    try {
      changes.push(action === "install" ? await installHook(c.ctx, t) : await uninstallHook(c.ctx, t));
    } catch (error) {
      changes.push({ client: t.id, status: "unchanged", file: t.hook.file, detail: `error: ${(error as Error).message}` });
    }
  }
  for (const ch of changes) {
    c.out.line(`${ch.client.padEnd(12)} ${ch.status.padEnd(10)} ${ch.detail}`);
    if (ch.note) c.out.line(`${"".padEnd(12)} ${"".padEnd(10)} note: ${ch.note}`);
  }
  c.out.data({ action, changes });
  return changes.some((ch) => ch.detail.startsWith("error:")) ? 1 : 0;
}
