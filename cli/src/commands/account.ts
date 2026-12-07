import { MeResponseSchema } from "@skillshare/core/api";
import { Api } from "../api.ts";
import { browserLogin } from "../auth.ts";
import { loadConfig, normalizeServer, saveConfig } from "../config.ts";
import { CliError, EXIT, usageError } from "../errors.ts";
import { bool, type Cmd, config, str } from "./common.ts";

export async function login(c: Cmd): Promise<void> {
  const stored = await loadConfig(c.ctx);
  const serverArg = str(c.values, "server") ?? c.positionals[0] ?? c.ctx.env.SKILLSHARE_SERVER ?? stored.server;
  if (!serverArg) throw usageError("Which skillshare server?", "Run `skillshare login --server https://<your skillshare server>`.");
  const server = normalizeServer(serverArg);
  const { clientId, tokens, meta } = await browserLogin(c.ctx, c.out, server, { noBrowser: bool(c.values, "no-browser") });
  const cfg = { ...stored, server };
  cfg.auth = {
    server,
    client_id: clientId,
    token_endpoint: meta.token_endpoint,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: tokens.expires_in ? new Date(c.ctx.now() + tokens.expires_in * 1000).toISOString() : undefined,
  };
  await saveConfig(c.ctx, cfg);
  const me = await new Api(c.ctx, cfg).request("GET", "/me", { schema: MeResponseSchema });
  cfg.auth.email = me.email;
  cfg.auth.handle = me.handle;
  await saveConfig(c.ctx, cfg);
  c.out.line(`Signed in to ${server} as ${me.email} (@${me.handle}).`);
  c.out.line("Next: `skillshare search` to find skills, `skillshare hooks install` to check for updates when your agent starts.");
  c.out.data({ server, email: me.email, handle: me.handle });
}

export async function logout(c: Cmd): Promise<void> {
  const cfg = await loadConfig(c.ctx);
  const had = Boolean(cfg.auth);
  delete cfg.auth;
  await saveConfig(c.ctx, cfg);
  c.out.line(had ? "Signed out (local tokens removed)." : "You were not signed in.");
  c.out.data({ signed_out: had });
}

export async function whoami(c: Cmd): Promise<void> {
  const cfg = await config(c);
  if (!cfg.auth || !cfg.server) {
    throw new CliError("not_logged_in", "You are not logged in.", { exitCode: EXIT.AUTH, hint: "Run `skillshare login --server https://<your skillshare server>`." });
  }
  const me = await new Api(c.ctx, cfg).request("GET", "/me", { schema: MeResponseSchema });
  c.out.line(`${me.email} (@${me.handle})${me.is_admin ? " [admin]" : ""}`);
  c.out.line(`server: ${cfg.server}`);
  c.out.line(`skills owned: ${me.counts.skills_owned}, shared with you: ${me.counts.shared_with_me}, installs: ${me.counts.installs}`);
  c.out.data({ server: cfg.server, ...me });
}
