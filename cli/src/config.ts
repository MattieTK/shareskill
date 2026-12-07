import { z } from "zod";
import type { Ctx } from "./context.ts";
import { CliError } from "./errors.ts";
import { ensurePrivateDir, readJsonFile, writeJsonFile } from "./fsutil.ts";
import { configPath, skillshareHome } from "./paths.ts";

/** Stored OAuth session for one server. Never printed. */
const AuthSchema = z.looseObject({
  server: z.string(),
  client_id: z.string(),
  token_endpoint: z.string().optional(),
  access_token: z.string(),
  refresh_token: z.string().optional(),
  /** ISO 8601. */
  expires_at: z.string().optional(),
  email: z.string().optional(),
  handle: z.string().optional(),
});
export type Auth = z.infer<typeof AuthSchema>;

const ClientOverrideSchema = z.looseObject({
  /** User-scope skills directory override (absolute or `~/…`). */
  userDir: z.string().optional(),
  /** Project-scope skills directory override (relative to the project root). */
  projectDir: z.string().optional(),
  /** Never treat this client as detected / never install into it. */
  disabled: z.boolean().optional(),
});
export type ClientOverride = z.infer<typeof ClientOverrideSchema>;

export const ConfigSchema = z.looseObject({
  server: z.string().optional(),
  auth: AuthSchema.optional(),
  clients: z.record(z.string(), ClientOverrideSchema).optional(),
  /** Clients used by `install` when no `--client` is given (instead of detection). */
  defaultClients: z.array(z.string()).optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

export async function loadConfig(ctx: Ctx): Promise<Config> {
  let raw: unknown;
  try {
    raw = await readJsonFile(configPath(ctx));
  } catch (error) {
    throw new CliError("config_invalid", `Could not read ${configPath(ctx)}: ${(error as Error).message}`, {
      hint: "Fix or delete the file, then run `skillshare login` again.",
    });
  }
  if (raw === undefined) return {};
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError("config_invalid", `${configPath(ctx)} is not a valid skillshare config.`, {
      hint: "Fix or delete the file, then run `skillshare login` again.",
    });
  }
  return parsed.data;
}

/** Writes config.json with mode 0600 inside a 0700 directory. */
export async function saveConfig(ctx: Ctx, config: Config): Promise<void> {
  await ensurePrivateDir(skillshareHome(ctx));
  await writeJsonFile(configPath(ctx), config, 0o600);
}

/** Normalizes a server URL to its origin (plus path, without a trailing slash). */
export function normalizeServer(input: string): string {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    throw new CliError("bad_server_url", `Not a valid server URL: ${input}`, { hint: "Example: skillshare login --server https://skills.example.com" });
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new CliError("insecure_server_url", `Refusing to use ${url.protocol}// for a non-local server.`, { hint: "Use an https:// URL." });
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Server URL from `SKILLSHARE_SERVER`, else config. */
export function resolveServer(ctx: Ctx, config: Config): string | undefined {
  const fromEnv = ctx.env.SKILLSHARE_SERVER;
  if (fromEnv) return normalizeServer(fromEnv);
  return config.server;
}
