import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkError } from "./api.ts";
import type { Ctx } from "./context.ts";
import { CliError, EXIT } from "./errors.ts";
import type { Output } from "./output.ts";

export interface AuthServerMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

const b64url = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

async function postJson(ctx: Ctx, server: string, url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw networkError(server, error);
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // leave empty
  }
  return { status: res.status, body };
}

/** RFC 8414 metadata, with the Worker's known defaults as a fallback. */
export async function discover(ctx: Ctx, server: string): Promise<AuthServerMetadata> {
  const base = new URL(`${server}/`);
  const path = base.pathname.replace(/\/+$/, "");
  const wellKnown = new URL(`/.well-known/oauth-authorization-server${path}`, base.origin).toString();
  const defaults: AuthServerMetadata = {
    authorization_endpoint: new URL("authorize", base).toString(),
    token_endpoint: new URL("oauth/token", base).toString(),
    registration_endpoint: new URL("oauth/register", base).toString(),
  };
  let res: Response;
  try {
    res = await ctx.fetch(wellKnown, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw networkError(server, error);
  }
  if (!res.ok) {
    if (res.status === 404) return defaults;
    throw new CliError("oauth_discovery_failed", `OAuth discovery at ${wellKnown} failed (HTTP ${res.status}).`, {
      hint: "Check the server URL; it should be your skillshare Worker's origin.",
    });
  }
  const meta = (await res.json()) as Partial<AuthServerMetadata>;
  return {
    authorization_endpoint: meta.authorization_endpoint ?? defaults.authorization_endpoint,
    token_endpoint: meta.token_endpoint ?? defaults.token_endpoint,
    registration_endpoint: meta.registration_endpoint ?? defaults.registration_endpoint,
  };
}

/** Dynamic client registration as a public loopback client (the port is ignored by the server, RFC 8252). */
export async function registerClient(ctx: Ctx, server: string, meta: AuthServerMetadata): Promise<string> {
  if (!meta.registration_endpoint) {
    throw new CliError("oauth_no_registration", "The server does not offer dynamic client registration.");
  }
  const { status, body } = await postJson(ctx, server, meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "skillshare CLI",
      redirect_uris: ["http://127.0.0.1/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (status >= 300 || typeof body.client_id !== "string") {
    throw new CliError("oauth_registration_failed", `Client registration failed (HTTP ${status}).`, { hint: "Check the server URL and try again." });
  }
  return body.client_id;
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;margin:4rem auto;max-width:32rem;padding:0 1rem}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style><h1>${title}</h1><p>${text}</p>`;

interface Callback {
  redirectUri: string;
  result: Promise<string>;
  close(): void;
}

/** One-shot loopback server on 127.0.0.1:<random>/callback; resolves with the code after checking `state`. */
export async function startCallbackServer(state: string, timeoutMs: number): Promise<Callback> {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const result = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });
  result.catch(() => {});
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const send = (status: number, title: string, text: string) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
      res.end(PAGE(title, text));
    };
    if (url.searchParams.get("state") !== state) {
      send(400, "Sign-in failed", "The response did not match this login attempt (state mismatch). Run <code>skillshare login</code> again.");
      rejectCode(new CliError("oauth_state_mismatch", "Login failed: the OAuth state did not match.", { exitCode: EXIT.AUTH, hint: "Run `skillshare login` again." }));
      return;
    }
    const error = url.searchParams.get("error");
    if (error) {
      const description = url.searchParams.get("error_description") ?? error;
      send(400, "Sign-in failed", "You can close this tab and check the terminal.");
      rejectCode(new CliError("oauth_denied", `Login failed: ${description}`, { exitCode: EXIT.AUTH, hint: "Run `skillshare login` to try again." }));
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      send(400, "Sign-in failed", "No authorization code was returned.");
      rejectCode(new CliError("oauth_no_code", "Login failed: no authorization code.", { exitCode: EXIT.AUTH }));
      return;
    }
    send(200, "Signed in to skillshare", "You can close this tab and return to the terminal.");
    resolveCode(code);
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => res());
  });
  const { port } = server.address() as AddressInfo;
  const timer = setTimeout(
    () => rejectCode(new CliError("login_timeout", "Timed out waiting for the browser sign-in.", { exitCode: EXIT.AUTH, hint: "Run `skillshare login` again." })),
    timeoutMs,
  );
  timer.unref();
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    result,
    close() {
      clearTimeout(timer);
      server.closeAllConnections?.();
      server.close();
    },
  };
}

export async function exchangeToken(ctx: Ctx, server: string, meta: AuthServerMetadata, params: Record<string, string>): Promise<TokenSet> {
  const { status, body } = await postJson(ctx, server, meta.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params),
  });
  if (status >= 300 || typeof body.access_token !== "string") {
    const reason = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : `HTTP ${status}`;
    throw new CliError("oauth_token_failed", `Token exchange failed: ${reason}`, { exitCode: EXIT.AUTH, hint: "Run `skillshare login` again." });
  }
  return {
    access_token: body.access_token,
    refresh_token: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    expires_in: typeof body.expires_in === "number" ? body.expires_in : undefined,
  };
}

export interface LoginResult {
  clientId: string;
  tokens: TokenSet;
  meta: AuthServerMetadata;
}

/** Authorization code + PKCE (S256) with a loopback redirect. */
export async function browserLogin(ctx: Ctx, out: Output, server: string, opts: { noBrowser?: boolean; timeoutMs?: number } = {}): Promise<LoginResult> {
  const meta = await discover(ctx, server);
  // Register fresh each login: registrations expire after inactivity, and a
  // stale client_id would only fail inside the browser.
  const clientId = await registerClient(ctx, server, meta);
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(16));
  const resource = new URL(server).origin;
  const callback = await startCallbackServer(state, opts.timeoutMs ?? 5 * 60_000);
  try {
    const authorize = new URL(meta.authorization_endpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", callback.redirectUri);
    authorize.searchParams.set("resource", resource);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("state", state);
    const opened = opts.noBrowser ? false : await ctx.openBrowser(authorize.toString());
    out.progress(opened ? "Opened your browser to sign in. If it didn't open, visit:" : "Open this URL in your browser to sign in:");
    out.progress(`  ${authorize.toString()}`);
    out.progress("Waiting for sign-in…");
    const code = await callback.result;
    const tokens = await exchangeToken(ctx, server, meta, {
      grant_type: "authorization_code",
      code,
      redirect_uri: callback.redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    });
    return { clientId, tokens, meta };
  } finally {
    callback.close();
  }
}
