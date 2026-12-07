import { join } from "node:path";
import type { Ctx } from "./context.ts";

/** `~/.skillshare`, relocatable with `SKILLSHARE_HOME`. */
export function skillshareHome(ctx: Ctx): string {
  return ctx.env.SKILLSHARE_HOME || join(ctx.home, ".skillshare");
}

export const configPath = (ctx: Ctx) => join(skillshareHome(ctx), "config.json");
export const lockfilePath = (ctx: Ctx) => join(skillshareHome(ctx), "skillshare.lock.json");
export const lockMutexPath = (ctx: Ctx) => join(skillshareHome(ctx), "skillshare.lock.json.lock");
export const stagingRoot = (ctx: Ctx) => join(skillshareHome(ctx), "staging");

/** Expand a leading `~` / `~/` against the context's home directory. */
export function expandHome(ctx: Ctx, p: string): string {
  if (p === "~") return ctx.home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(ctx.home, p.slice(2));
  return p;
}
