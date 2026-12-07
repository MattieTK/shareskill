import { ErrorBodySchema } from "@shareskill/core/api";
import type { z } from "zod";
import { type Auth, type Config, saveConfig } from "./config.ts";
import type { Ctx } from "./context.ts";
import { CliError, EXIT } from "./errors.ts";

export interface ApiOptions {
  /** Per-request timeout (ms). Default 60s. */
  timeoutMs?: number;
  /** Abort everything (e.g. `sync`'s overall deadline). */
  signal?: AbortSignal;
}

export interface RequestOptions<S extends z.ZodType> {
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  schema: S;
}

function signalFor(opts: ApiOptions): AbortSignal {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
  return opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
}

export function networkError(server: string, error: unknown): CliError {
  const cause = error instanceof Error ? ((error.cause as Error | undefined)?.message ?? error.message) : String(error);
  const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  return new CliError("network", timedOut ? `Timed out talking to ${server}.` : `Could not reach ${server}: ${cause}`, {
    exitCode: EXIT.NETWORK,
    hint: "Check your network connection and the server URL (`shareskill whoami`).",
  });
}

/** Path segment for a skill id: `@ns/name` → `ns/name` (each part URL-encoded). */
export function skillPath(id: { namespace: string; name: string }): string {
  return `${encodeURIComponent(id.namespace)}/${encodeURIComponent(id.name)}`;
}

/** Bearer-authenticated client for `/api/v1`. Refreshes the access token when needed. */
export class Api {
  readonly server: string;
  readonly ctx: Ctx;
  readonly opts: ApiOptions;
  private readonly config: Config;
  private auth: Auth;

  constructor(ctx: Ctx, config: Config, opts: ApiOptions = {}) {
    this.ctx = ctx;
    this.config = config;
    this.opts = opts;
    const auth = config.auth;
    if (!auth || !config.server) {
      throw new CliError("not_logged_in", "You are not logged in to a shareskill server.", {
        exitCode: EXIT.AUTH,
        hint: "Run `shareskill login --server https://<your shareskill server>`.",
      });
    }
    this.server = config.server;
    this.auth = auth;
  }

  get email(): string | undefined {
    return this.auth.email;
  }

  url(path: string): string {
    return new URL(path, `${this.server}/`).toString();
  }

  /** Resolves a possibly relative URL returned by the server. */
  absolute(url: string): string {
    return new URL(url, `${this.server}/`).toString();
  }

  private expiresSoon(): boolean {
    if (!this.auth.expires_at) return false;
    return Date.parse(this.auth.expires_at) - this.ctx.now() < 60_000;
  }

  private sessionExpired(): CliError {
    return new CliError("session_expired", "Your shareskill session has expired.", {
      exitCode: EXIT.AUTH,
      hint: "Run `shareskill login` to sign in again.",
    });
  }

  /** Exchanges the refresh token; persists the new tokens. */
  async refresh(): Promise<void> {
    if (!this.auth.refresh_token) throw this.sessionExpired();
    const tokenUrl = this.auth.token_endpoint ?? this.url("/oauth/token");
    let res: Response;
    try {
      res = await this.ctx.fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: this.auth.refresh_token,
          client_id: this.auth.client_id,
          resource: new URL(this.server).origin,
        }),
        signal: signalFor(this.opts),
      });
    } catch (error) {
      throw networkError(this.server, error);
    }
    if (!res.ok) throw this.sessionExpired();
    const body = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!body.access_token) throw this.sessionExpired();
    this.auth = {
      ...this.auth,
      access_token: body.access_token,
      refresh_token: body.refresh_token ?? this.auth.refresh_token,
      expires_at: body.expires_in ? new Date(this.ctx.now() + body.expires_in * 1000).toISOString() : undefined,
    };
    this.config.auth = this.auth;
    await saveConfig(this.ctx, this.config);
  }

  async request<S extends z.ZodType>(method: string, path: string, opts: RequestOptions<S>): Promise<z.infer<S>> {
    if (this.expiresSoon()) await this.refresh();
    let res = await this.send(method, path, opts);
    if (res.status === 401) {
      await this.refresh();
      res = await this.send(method, path, opts);
      if (res.status === 401) throw this.sessionExpired();
    }
    let body: unknown;
    const text = await res.text();
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new CliError("bad_response", `Unexpected non-JSON response from ${method} ${path} (HTTP ${res.status}).`, {
        hint: "Is the server URL right? `shareskill whoami` shows it.",
      });
    }
    if (!res.ok) throw apiError(res.status, body);
    const parsed = opts.schema.safeParse(body);
    if (!parsed.success) {
      throw new CliError("bad_response", `The server's response to ${method} ${path} did not match the expected format.`, {
        details: parsed.error.issues.slice(0, 5),
        hint: "The CLI and server versions may be out of sync; update the CLI.",
      });
    }
    return parsed.data;
  }

  private async send(method: string, path: string, opts: RequestOptions<z.ZodType>): Promise<Response> {
    const url = new URL(this.url(`/api/v1${path}`));
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.auth.access_token}`, Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    try {
      return await this.ctx.fetch(url, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: signalFor(this.opts),
      });
    } catch (error) {
      throw networkError(this.server, error);
    }
  }

  /**
   * GET/PUT against a signed bundle URL. Tries unauthenticated first (the HMAC
   * token in the path is the credential); if a same-origin edge proxy (such as
   * Cloudflare Access Managed OAuth) answers 401, retries with the Bearer token.
   */
  async signed(method: "GET" | "PUT", url: string, body?: Uint8Array): Promise<Uint8Array> {
    const target = this.absolute(url);
    const sendSigned = async (withBearer: boolean): Promise<Response> => {
      const headers: Record<string, string> = body ? { "Content-Type": "application/gzip" } : {};
      if (withBearer) headers.Authorization = `Bearer ${this.auth.access_token}`;
      try {
        return await this.ctx.fetch(target, {
          method,
          headers,
          body,
          signal: signalFor({ ...this.opts, timeoutMs: this.opts.timeoutMs ?? 120_000 }),
        });
      } catch (error) {
        throw networkError(this.server, error);
      }
    };

    let res = await sendSigned(false);
    if (res.status === 401 && new URL(target).origin === new URL(this.server).origin) {
      if (this.expiresSoon()) await this.refresh();
      res = await sendSigned(true);
      if (res.status === 401) {
        await this.refresh();
        res = await sendSigned(true);
      }
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        parsed = undefined;
      }
      if (parsed !== undefined) throw apiError(res.status, parsed);
      throw new CliError("bundle_transfer_failed", `Bundle ${method === "GET" ? "download" : "upload"} failed (HTTP ${res.status}).`, {
        hint: res.status === 403 || res.status === 410 ? "The signed URL expired; retry the command." : undefined,
      });
    }
    return bytes;
  }
}

const HINTS: Record<number, string> = {
  403: "You don't have permission for this (only the owner can change a skill).",
  404: "Check the id with `shareskill search`; it may not exist or not be shared with you.",
  429: "Rate limited; wait a bit and retry.",
};

export function apiError(status: number, body: unknown): CliError {
  const parsed = ErrorBodySchema.safeParse(body);
  if (parsed.success) {
    const { code, message, details } = parsed.data.error;
    const exitCode = status === 401 ? EXIT.AUTH : code === "validation_failed" ? EXIT.BLOCKED : EXIT.ERROR;
    return new CliError(code, message, { exitCode, details, hint: HINTS[status] });
  }
  return new CliError("http_error", `Server returned HTTP ${status}.`, { hint: HINTS[status] });
}
