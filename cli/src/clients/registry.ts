import { CLIENT_PATHS, type ClientPathContext, type ClientPaths, type HookSupport, type LocalClientId } from "@skillshare/core";
import { join } from "node:path";
import type { Ctx } from "../context.ts";

/**
 * Local agent clients skillshare can install into.
 *
 * The table itself (paths, relocation env vars, hooks, doc sources) lives in
 * @skillshare/core (`packages/core/src/clients.ts`) so the Worker's
 * `setup_skillshare` tool shows the same folders. This module binds it to a
 * CLI context: the real home, environment and `node:path` join.
 */
export { LOCAL_CLIENT_IDS, type HookSupport, type LocalClientId } from "@skillshare/core";

export interface ClientDef {
  id: LocalClientId;
  displayName: string;
  /** Executables whose presence on PATH means the client is installed. */
  binaries: string[];
  /** The client's config directory (presence = installed). */
  configDir(ctx: Ctx): string;
  /** Native user-scope skills directory. */
  userDir(ctx: Ctx): string;
  /** Native project-scope skills directory, relative to the project root. */
  projectDir: string;
  /** Other user-scope directories the client also reads skills from. */
  userReads(ctx: Ctx): string[];
  /** Other project-scope directories (relative) the client also reads. */
  projectReads(ctx: Ctx): string[];
  /** Skill directory names the client reserves. */
  reservedNames: string[];
  hook(ctx: Ctx): HookSupport;
  /** Documentation sources (shown by `skillshare clients --json`). */
  sources: string[];
}

const pathContext = (ctx: Ctx): ClientPathContext => ({ home: ctx.home, env: ctx.env, join });

function bind(client: ClientPaths): ClientDef {
  return {
    id: client.id,
    displayName: client.displayName,
    binaries: client.binaries,
    configDir: (ctx) => client.configDir(pathContext(ctx)),
    userDir: (ctx) => client.userDir(pathContext(ctx)),
    projectDir: client.projectDir,
    userReads: (ctx) => client.userReads(pathContext(ctx)),
    projectReads: (ctx) => client.projectReads(pathContext(ctx)),
    reservedNames: client.reservedNames,
    hook: (ctx) => client.hook(pathContext(ctx)),
    sources: client.sources,
  };
}

/** In install-planning order: earlier clients' directories are reused by later ones. */
export const CLIENT_DEFS: readonly ClientDef[] = CLIENT_PATHS.map(bind);

export function clientDef(id: string): ClientDef | undefined {
  return CLIENT_DEFS.find((c) => c.id === id);
}
