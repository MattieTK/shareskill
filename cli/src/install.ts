import { type BundleFile, BundleError, isValidSkillName, parseSkillId, parseSkillMd, sha256Hex, STORED_BUNDLE_READ_LIMITS, unpackBundle } from "@skillshare/core";
import { type ClientSchema, DownloadResponseSchema, RecordInstallResponseSchema, type DownloadResponse } from "@skillshare/core/api";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { z } from "zod";
import { type Api, skillPath } from "./api.ts";
import type { Ctx } from "./context.ts";
import { CliError, EXIT, errorMessage } from "./errors.ts";
import { copyTree, ensureDir, ensurePrivateDir, pathExists, removeTree, tempSuffix } from "./fsutil.ts";
import type { InstallRecord, Lockfile } from "./lockfile.ts";
import type { Output } from "./output.ts";
import { stagingRoot } from "./paths.ts";

/** Written into every directory skillshare installs; nothing without it is ever modified or removed. */
export const MARKER_FILE = ".skillshare.json";

export interface Marker {
  id: string;
  version: number;
  sha256: string;
  /** Directory name, when installed `--as` something other than the skill name. */
  local_name?: string;
  installed_at: string;
  server?: string;
}

export async function readMarker(dir: string): Promise<Marker | undefined> {
  try {
    const value = JSON.parse(await readFile(join(dir, MARKER_FILE), "utf8")) as Partial<Marker>;
    if (typeof value.id === "string" && typeof value.version === "number") return value as Marker;
    return undefined;
  } catch {
    return undefined;
  }
}

export type TargetState =
  | { state: "absent" }
  | { state: "ours"; marker: Marker }
  | { state: "other-skill"; marker: Marker }
  | { state: "unmanaged" };

/** What occupies `path`: nothing, this skill, another skillshare skill, or something we don't own. */
export async function inspectTarget(path: string, id: string): Promise<TargetState> {
  if (!(await pathExists(path))) return { state: "absent" };
  const marker = await readMarker(path);
  if (!marker) return { state: "unmanaged" };
  return marker.id === id ? { state: "ours", marker } : { state: "other-skill", marker };
}

export function conflictError(path: string, state: TargetState, id: string): CliError {
  const what = state.state === "other-skill" ? `another skill (${state.marker.id})` : "a directory skillshare did not install (your own skill?)";
  const name = parseSkillId(id)?.name ?? "skill";
  return new CliError("install_conflict", `${path} already exists and belongs to ${what}. Not touching it.`, {
    exitCode: EXIT.CONFLICT,
    hint: `Install under a different directory name, e.g. \`skillshare install ${id} --as ${name}-2\` (the copy's frontmatter name is rewritten to match).`,
  });
}

/**
 * Rewrites the frontmatter `name:` of SKILL.md so an `--as` copy stays
 * spec-valid (name must equal the directory name).
 */
export function rewriteSkillName(skillMd: string, newName: string): string {
  const bom = skillMd.startsWith("﻿") ? "﻿" : "";
  const text = skillMd.slice(bom.length);
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) throw new CliError("skill_md_invalid", "SKILL.md has no frontmatter; cannot rename it.");
  const rest = text.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!close) throw new CliError("skill_md_invalid", "SKILL.md frontmatter is not terminated; cannot rename it.");
  const fm = rest.slice(0, close.index);
  const nameLine = /^name[ \t]*:.*$/m;
  const newFm = nameLine.test(fm) ? fm.replace(nameLine, `name: ${newName}`) : `name: ${newName}\n${fm}`;
  const result = bom + open[0] + newFm + rest.slice(close.index);
  const check = parseSkillMd(result);
  if (check.frontmatter?.name !== newName) throw new CliError("skill_md_invalid", "Could not rewrite the SKILL.md name for --as.");
  return result;
}

export function checkLocalName(name: string): void {
  if (!isValidSkillName(name)) {
    throw new CliError("bad_local_name", `"${name}" is not a valid skill directory name.`, {
      exitCode: EXIT.USAGE,
      hint: "Use 1-64 lowercase letters, digits and single hyphens, e.g. --as my-skill-2.",
    });
  }
}

export interface FetchedBundle {
  download: DownloadResponse;
  files: BundleFile[];
}

/** POST …/download, GET the signed URL, verify sha256 and manifest, unpack with core's safety checks. */
export async function fetchBundle(api: Api, id: string, opts: { version?: number; client?: z.infer<typeof ClientSchema> } = {}): Promise<FetchedBundle> {
  const parsed = parseSkillId(id);
  if (!parsed) throw invalidId(id);
  const body: Record<string, unknown> = {};
  if (opts.version !== undefined) body.version = opts.version;
  if (opts.client) body.client = opts.client;
  const download = await api.request("POST", `/skills/${skillPath(parsed)}/download`, { body, schema: DownloadResponseSchema });
  const bytes = await api.signed("GET", download.url);
  const actual = await sha256Hex(bytes);
  if (actual !== download.sha256) {
    throw new CliError("hash_mismatch", `Downloaded bundle for ${id} v${download.version} failed verification (sha256 ${actual.slice(0, 12)}… ≠ expected ${download.sha256.slice(0, 12)}…). Nothing was installed.`, {
      hint: "Retry; if it keeps failing, tell the skill's owner or your skillshare admin.",
    });
  }
  let files: BundleFile[];
  try {
    // Published bundles were validated at publish time; older ones may be up to 20 MiB uncompressed.
    ({ files } = await unpackBundle(bytes, STORED_BUNDLE_READ_LIMITS));
  } catch (error) {
    if (error instanceof BundleError) {
      throw new CliError("bundle_rejected", `The bundle for ${id} failed safety checks: ${error.issues.map((i) => `${i.path || "bundle"}: ${i.message}`).join("; ")}`, {
        details: error.issues,
      });
    }
    throw error;
  }
  if (download.manifest.length > 0) {
    const byPath = new Map(download.manifest.map((m) => [m.path, m]));
    for (const file of files) {
      const entry = byPath.get(file.path);
      if (!entry || entry.sha256 !== (await sha256Hex(file.data))) {
        throw new CliError("manifest_mismatch", `Bundle content for ${id} does not match its manifest (${file.path}). Nothing was installed.`);
      }
    }
    if (byPath.size !== files.length) throw new CliError("manifest_mismatch", `Bundle for ${id} is missing files listed in its manifest. Nothing was installed.`);
  }
  if (!files.some((f) => f.path === "SKILL.md")) throw new CliError("bundle_rejected", `The bundle for ${id} has no SKILL.md.`);
  return { download, files };
}

export function invalidId(id: string): CliError {
  return new CliError("bad_skill_id", `"${id}" is not a skill id.`, { exitCode: EXIT.USAGE, hint: "Skill ids look like @handle/skill-name (see `skillshare search`)." });
}

/** Writes bundle files + marker into a fresh dir under ~/.skillshare/staging. */
export async function stageSkill(ctx: Ctx, files: readonly { path: string; data: Uint8Array; executable: boolean }[], localName: string, marker: Marker, skillName: string): Promise<string> {
  await ensurePrivateDir(stagingRoot(ctx));
  const dir = join(stagingRoot(ctx), `${localName}-${tempSuffix()}`);
  await writeFilesInto(dir, files, localName !== skillName ? localName : undefined);
  await writeFile(join(dir, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o644 });
  return dir;
}

/** Writes files under `dir` (defence in depth: every path must stay inside). */
export async function writeFilesInto(dir: string, files: readonly { path: string; data: Uint8Array; executable: boolean }[], renameTo?: string): Promise<void> {
  const root = resolve(dir);
  await mkdir(root, { recursive: true });
  for (const file of files) {
    const target = resolve(root, file.path);
    if (!target.startsWith(root + sep)) throw new CliError("bundle_rejected", `Refusing to write outside the skill directory: ${file.path}`);
    await mkdir(dirname(target), { recursive: true });
    let data: Uint8Array | string = file.data;
    if (renameTo && file.path === "SKILL.md") data = rewriteSkillName(new TextDecoder().decode(file.data), renameTo);
    const mode = file.executable ? 0o755 : 0o644;
    await writeFile(target, data, { mode });
    await chmod(target, mode);
  }
}

/**
 * Copies a staged skill to `target` atomically: copy next to the target under
 * a hidden temp name, then rename into place (moving any previous copy of the
 * same skill aside first and deleting it afterwards). Re-checks ownership.
 */
export async function placeStaged(staged: string, target: string, id: string): Promise<void> {
  const parent = dirname(target);
  await ensureDir(parent);
  const state = await inspectTarget(target, id);
  if (state.state === "other-skill" || state.state === "unmanaged") throw conflictError(target, state, id);
  const tmp = join(parent, `.${basename(target)}.skillshare-new-${tempSuffix()}`);
  await copyTree(staged, tmp);
  if (state.state === "absent") {
    try {
      await rename(tmp, target);
    } catch (error) {
      await removeTree(tmp);
      throw error;
    }
    return;
  }
  const old = join(parent, `.${basename(target)}.skillshare-old-${tempSuffix()}`);
  await rename(target, old);
  try {
    await rename(tmp, target);
  } catch (error) {
    await rename(old, target).catch(() => {});
    await removeTree(tmp);
    throw error;
  }
  await removeTree(old);
}

export function describeFlags(flags: { executables: string[]; allowed_tools?: string }): string[] {
  const lines: string[] = [];
  if (flags.executables.length > 0) lines.push(`executable files: ${flags.executables.join(", ")}`);
  if (flags.allowed_tools) lines.push(`allowed-tools: ${flags.allowed_tools}`);
  return lines;
}

/** Server flags plus anything visible in the unpacked files (never trust only one side). */
export function mergeFlags(download: DownloadResponse, files: BundleFile[]): { executables: string[]; allowed_tools?: string } {
  const executables = [...new Set([...download.flags.executables, ...files.filter((f) => f.executable).map((f) => f.path)])].sort();
  const skillMd = files.find((f) => f.path === "SKILL.md");
  let allowed = download.flags.allowed_tools;
  if (!allowed && skillMd) {
    const fm = parseSkillMd(new TextDecoder().decode(skillMd.data)).frontmatter;
    const raw = fm?.["allowed-tools"];
    if (typeof raw === "string") allowed = raw;
    else if (Array.isArray(raw)) allowed = raw.join(" ");
  }
  return allowed ? { executables, allowed_tools: allowed } : { executables };
}

export interface InstallTarget {
  client: string;
  scope: "user" | "project";
  path: string;
}

export interface InstallOutcome {
  id: string;
  version: number;
  sha256: string;
  flags: { executables: string[]; allowed_tools?: string };
  installed: InstallTarget[];
}

/**
 * Downloads `id` once and writes it to every target path, then updates the
 * lockfile entry (one version per skill: other recorded copies are updated too)
 * and records the install per client (non-fatal on failure).
 */
export async function installToTargets(
  ctx: Ctx,
  api: Api,
  out: Output,
  lock: Lockfile,
  args: {
    id: string;
    version?: number;
    targets: InstallTarget[];
    /** Called after download, before writing: may throw to abort (e.g. declined prompt). */
    beforeWrite?: (fetched: FetchedBundle, flags: { executables: string[]; allowed_tools?: string }) => Promise<void>;
    autoUpdate?: boolean;
  },
): Promise<InstallOutcome> {
  const parsed = parseSkillId(args.id);
  if (!parsed) throw invalidId(args.id);
  const existing = lock.skills[args.id];
  // Every copy of the skill moves to the same version.
  const allTargets = dedupeTargets([...(existing?.installs ?? []), ...args.targets]);

  for (const t of allTargets) {
    const state = await inspectTarget(t.path, args.id);
    if (state.state === "other-skill" || state.state === "unmanaged") throw conflictError(t.path, state, args.id);
  }

  const firstClient = args.targets[0]?.client ?? allTargets[0]?.client;
  const fetched = await fetchBundle(api, args.id, { version: args.version, client: asApiClient(firstClient) });
  const flags = mergeFlags(fetched.download, fetched.files);
  if (args.beforeWrite) await args.beforeWrite(fetched, flags);

  const { download } = fetched;
  const now = new Date(ctx.now()).toISOString();
  const stagedByName = new Map<string, string>();
  const placed = new Set<string>();
  try {
    for (const t of allTargets) {
      if (placed.has(t.path)) continue; // shared copy (several clients read the same folder)
      placed.add(t.path);
      const localName = basename(t.path);
      let staged = stagedByName.get(localName);
      if (!staged) {
        const marker: Marker = { id: args.id, version: download.version, sha256: download.sha256, installed_at: now, server: api.server };
        if (localName !== parsed.name) marker.local_name = localName;
        staged = await stageSkill(ctx, fetched.files, localName, marker, parsed.name);
        stagedByName.set(localName, staged);
      }
      await placeStaged(staged, t.path, args.id);
    }
  } finally {
    for (const dir of stagedByName.values()) await removeTree(dir);
  }

  lock.skills[args.id] = {
    ...(existing ?? {}),
    version: download.version,
    sha256: download.sha256,
    autoUpdate: args.autoUpdate ?? existing?.autoUpdate ?? false,
    installs: allTargets,
    installedAt: existing?.installedAt ?? now,
    updatedAt: now,
  };

  const clients = [...new Set(allTargets.map((t) => t.client))];
  await Promise.all(
    clients.map(async (client) => {
      const apiClient = asApiClient(client);
      if (!apiClient) return;
      try {
        await api.request("POST", "/installs", { body: { id: args.id, version: download.version, client: apiClient }, schema: RecordInstallResponseSchema });
      } catch (error) {
        out.warn(`could not record the ${client} install on the server (${errorMessage(error)}); the skill is installed anyway.`);
      }
    }),
  );

  return { id: args.id, version: download.version, sha256: download.sha256, flags, installed: allTargets };
}

function asApiClient(client: string | undefined): z.infer<typeof ClientSchema> | undefined {
  return client === "claude-code" || client === "codex" || client === "opencode" || client === "pi" ? client : undefined;
}

export function dedupeTargets(targets: InstallTarget[]): InstallRecord[] {
  const seen = new Set<string>();
  const out: InstallRecord[] = [];
  for (const t of targets) {
    const key = `${t.client}\0${resolve(t.path)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ client: t.client, scope: t.scope, path: resolve(t.path) });
  }
  return out;
}

/** Removes `path` only if its marker says it is `id`. */
export async function removeInstalled(path: string, id: string): Promise<"removed" | "missing" | "not-ours"> {
  const state = await inspectTarget(path, id);
  if (state.state === "absent") return "missing";
  if (state.state !== "ours") return "not-ours";
  const trash = join(dirname(path), `.${basename(path)}.skillshare-del-${tempSuffix()}`);
  await rename(path, trash);
  await removeTree(trash);
  return "removed";
}
