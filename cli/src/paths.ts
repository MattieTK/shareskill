import { join } from "node:path";
import type { Ctx } from "./context.ts";

/** `~/.shareskill`, relocatable with `SHARESKILL_HOME`. */
export function shareskillHome(ctx: Ctx): string {
  return ctx.env.SHARESKILL_HOME || join(ctx.home, ".shareskill");
}

export const configPath = (ctx: Ctx) => join(shareskillHome(ctx), "config.json");
export const lockfilePath = (ctx: Ctx) => join(shareskillHome(ctx), "shareskill.lock.json");
export const lockMutexPath = (ctx: Ctx) => join(shareskillHome(ctx), "shareskill.lock.json.lock");
export const stagingRoot = (ctx: Ctx) => join(shareskillHome(ctx), "staging");

/** Expand a leading `~` / `~/` against the context's home directory. */
export function expandHome(ctx: Ctx, p: string): string {
  if (p === "~") return ctx.home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(ctx.home, p.slice(2));
  return p;
}
