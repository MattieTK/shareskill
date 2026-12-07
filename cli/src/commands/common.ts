import { parseSkillId } from "@skillshare/core";
import { Api, type ApiOptions } from "../api.ts";
import { type Config, loadConfig, normalizeServer } from "../config.ts";
import type { ConfirmationOptions } from "../confirm.ts";
import type { Ctx } from "../context.ts";
import { usageError } from "../errors.ts";
import { invalidId } from "../install.ts";
import type { Output } from "../output.ts";

export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;

export interface Cmd {
  ctx: Ctx;
  out: Output;
  values: Values;
  positionals: string[];
}

export const str = (v: Values, k: string): string | undefined => (typeof v[k] === "string" ? (v[k] as string) : undefined);
export const bool = (v: Values, k: string): boolean => v[k] === true;
export const list = (v: Values, k: string): string[] => {
  const x = v[k];
  if (Array.isArray(x)) return (x as unknown[]).filter((s): s is string => typeof s === "string");
  return typeof x === "string" ? [x] : [];
};

export function int(v: Values, k: string): number | undefined {
  const s = str(v, k);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1) throw usageError(`--${k} must be a positive integer.`);
  return n;
}

/** Loads config, applying `--server` / `SKILLSHARE_SERVER`. */
export async function config(c: Cmd): Promise<Config> {
  const cfg = await loadConfig(c.ctx);
  const server = str(c.values, "server") ?? c.ctx.env.SKILLSHARE_SERVER;
  if (server) {
    const normalized = normalizeServer(server);
    if (cfg.server && cfg.server !== normalized) {
      // A different server than the stored session: don't send our tokens there.
      return { ...cfg, server: normalized, auth: cfg.auth?.server === normalized ? cfg.auth : undefined };
    }
    cfg.server = normalized;
  }
  return cfg;
}

export async function api(c: Cmd, opts?: ApiOptions): Promise<Api> {
  return new Api(c.ctx, await config(c), opts);
}

/** Positional skill id, `@ns/name` (the leading `@` is optional). */
export function skillIdArg(c: Cmd, index = 0, what = "a skill id"): { id: string; namespace: string; name: string } {
  const raw = c.positionals[index];
  if (!raw) throw usageError(`Missing ${what}.`, "Skill ids look like @handle/skill-name (see `skillshare search`).");
  const parsed = parseSkillId(raw);
  if (!parsed) throw invalidId(raw);
  return { id: `@${parsed.namespace}/${parsed.name}`, ...parsed };
}

export function confirmationOptions(c: Cmd): ConfirmationOptions {
  return {
    noWait: bool(c.values, "no-wait"),
    confirmationId: str(c.values, "confirmation"),
    noBrowser: bool(c.values, "no-browser"),
  };
}

export const CONFIRM_OPTIONS = {
  "no-wait": { type: "boolean" },
  confirmation: { type: "string" },
  "no-browser": { type: "boolean" },
} as const;
