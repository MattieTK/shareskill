/**
 * Shared pieces of the end-to-end run: step reporting, child processes, the
 * local Worker (`cf dev` with dev auth, isolated state), a scripted "browser"
 * (cookie jar + the dev sign-in and confirmation forms) and isolated CLI users.
 *
 * Nothing here touches your real home directory: every CLI process gets a
 * fresh HOME and SKILLSHARE_HOME under the run's temporary directory, and an
 * environment built from scratch (so CLAUDE_CONFIG_DIR, CODEX_HOME,
 * XDG_CONFIG_HOME, ... from your shell can't leak in).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const WORKER_DIR = join(REPO, "worker");
export const CLI_BIN = join(REPO, "cli/dist/skillshare.mjs");
/** The fixed local D1 id from worker/cloudflare.config.ts (dev/test mode). */
const LOCAL_D1_ID = "00000000-0000-4000-8000-000000000001";
/** The e2e company domain (overrides COMPANY_DOMAINS for this run only). */
export const DOMAIN = "e2e.example.com";

// ---------------------------------------------------------------------------
// Reporting

export interface StepResult {
  scenario: string;
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}

export const results: StepResult[] = [];

export class Scenario {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  /** Runs one step; logs ✓/✗ and records the result. A failing step stops the scenario (rethrows). */
  async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      const value = await fn();
      const ms = Date.now() - started;
      results.push({ scenario: this.name, name, ok: true, ms });
      console.log(`  ✓ ${name} (${ms} ms)`);
      return value;
    } catch (error) {
      const ms = Date.now() - started;
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      results.push({ scenario: this.name, name, ok: false, ms, error: message });
      console.log(`  ✗ ${name} (${ms} ms)\n${indent(message, "      ")}`);
      throw error;
    }
  }

  note(text: string): void {
    console.log(`      ${text}`);
  }
}

export function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

/** Visible text of an HTML page (for error messages). */
export function pageText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
}

export function assert(condition: unknown, message: string, detail?: unknown): asserts condition {
  if (!condition) {
    throw new Error(detail === undefined ? message : `${message}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);
  }
}

export function assertEqual<T>(actual: T, expected: T, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${message}: expected ${e}, got ${a}`);
}

// ---------------------------------------------------------------------------
// Processes

/** Every child still running; killed when the run ends, so a failed step leaves nothing behind. */
const children = new Set<ChildProcess>();
function track(child: ChildProcess): ChildProcess {
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}
export function killChildren(): void {
  for (const child of children) child.kill("SIGKILL");
  children.clear();
}
process.on("exit", killChildren);

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    track(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} ${args.join(" ")} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, opts.timeoutMs ?? 120_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(opts.input ?? "");
  });
}

/** Runs a shell command line with bash (for the MCP install/upload steps, followed literally). */
export function sh(command: string, env: NodeJS.ProcessEnv, cwd?: string): Promise<RunResult> {
  return run("/bin/bash", ["-euo", "pipefail", "-c", command], { env, cwd });
}

async function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

export async function makeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "skillshare-e2e-"));
}

// ---------------------------------------------------------------------------
// The Worker (cf dev)

export interface WorkerHandle {
  origin: string;
  logFile: string;
  stop(): Promise<void>;
}

function cfBinary(): string {
  const local = join(WORKER_DIR, "node_modules/.bin/cf");
  return existsSync(local) ? local : "cf";
}

/**
 * Applies the migrations to a fresh local state directory and starts `cf dev`
 * on 127.0.0.1:<free port> (localhost only) with dev auth, using that state and
 * an e2e `.dev.vars` (see worker/vite.config.ts). Your own `.cloudflare/state`
 * and `.dev.vars` are not used.
 */
export async function startWorker(root: string): Promise<WorkerHandle> {
  const port = Number(process.env.E2E_PORT) || (await freePort());
  const origin = `http://127.0.0.1:${port}`;
  const stateDir = join(root, "worker-state");
  const varsDir = join(root, "worker-vars");
  await mkdir(varsDir, { recursive: true });
  const key = () => randomBytes(32).toString("hex");
  await writeFile(
    join(varsDir, ".dev.vars"),
    [
      "DEV_AUTH_ACK=i-understand",
      `COOKIE_ENCRYPTION_KEY=${key()}`,
      `BUNDLE_URL_SIGNING_KEY=${key()}`,
      "ACCESS_CLIENT_ID=",
      "ACCESS_CLIENT_SECRET=",
      "ACCESS_AUTHORIZATION_URL=",
      "ACCESS_TOKEN_URL=",
      "ACCESS_JWKS_URL=",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const cf = cfBinary();
  const migrate = await run(cf, ["d1", "migrations", "apply", LOCAL_D1_ID, "--local", "--persist-to", stateDir], { cwd: WORKER_DIR });
  if (migrate.code !== 0) throw new Error(`cf d1 migrations apply failed:\n${migrate.stdout}\n${migrate.stderr}`);

  const logFile = join(root, "worker.log");
  const { createWriteStream } = await import("node:fs");
  const log = createWriteStream(logFile);
  const child: ChildProcess = spawn(cf, ["dev", "--", "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: WORKER_DIR,
    env: {
      ...process.env,
      SKILLSHARE_DEV_STATE_DIR: stateDir,
      SKILLSHARE_DEV_VARS_DIR: varsDir,
      // Text vars can't come from .dev.vars (it only supplies secrets); see worker/cloudflare.config.ts.
      SKILLSHARE_DEV_COMPANY_DOMAINS: DOMAIN,
      SKILLSHARE_DEV_ADMIN_EMAILS: "",
      SKILLSHARE_DEV_PUBLIC_URL: origin,
      SKILLSHARE_DEV_AUTH_MODE: "dev",
      BROWSER: "none",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group, so stop() also ends vite/workerd children
  });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  let exited = false;
  child.on("exit", () => (exited = true));

  const stop = async () => {
    if (exited || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return;
    }
    for (let i = 0; i < 50 && !exited; i++) await new Promise((r) => setTimeout(r, 100));
    if (!exited) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    log.end();
  };

  const deadline = Date.now() + 120_000;
  for (;;) {
    if (exited) throw new Error(`cf dev exited early; see ${logFile}`);
    try {
      const res = await fetch(`${origin}/.well-known/oauth-protected-resource`);
      if (res.ok) {
        const meta = (await res.json()) as { resource?: string };
        if (meta.resource !== origin) throw new Error(`unexpected resource ${meta.resource}`);
        break;
      }
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`cf dev did not come up within 120 s; see ${logFile}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { origin, logFile, stop };
}

// ---------------------------------------------------------------------------
// A scripted browser

/** Minimal browser: a cookie jar, manual redirects, and the dev auth / confirmation forms. */
export class Browser {
  private readonly cookies = new Map<string, string>();
  readonly origin: string;

  constructor(origin: string) {
    this.origin = origin;
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.method === "POST") headers.set("Origin", new URL(url).origin);
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(cookie) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  /**
   * The dev consent page: GET the authorize URL, submit "Allow" with `email`.
   * Returns the redirect back to the client (with `code` and `state`).
   */
  async authorize(authorizeUrl: string, email: string): Promise<URL> {
    const page = await this.fetch(authorizeUrl);
    const html = await page.text();
    assert(page.status === 200, `GET /authorize returned ${page.status}`, pageText(html));
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
    assert(handle, "no consent handle on the authorize page", html.slice(0, 500));
    const res = await this.fetch(new URL("/authorize", authorizeUrl).toString(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle, action: "allow", email }),
    });
    assert(res.status === 302, `POST /authorize returned ${res.status}`, pageText(await res.text()));
    return new URL(res.headers.get("Location")!);
  }

  /** Signs in to the browser pages (dev /login form). */
  async login(email: string): Promise<void> {
    const res = await this.fetch(`${this.origin}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ return_to: "/", email }),
    });
    assert(res.status === 302 || res.status === 303, `POST /login returned ${res.status}`, pageText(await res.text()));
    assert([...this.cookies.keys()].some((k) => k.includes("skillshare-session")), "no session cookie after /login");
  }

  /** Opens a /confirm/<token> page (must be signed in) and presses Confirm or Cancel. Returns the result page text. */
  async decide(confirmUrl: string, decision: "confirm" | "cancel"): Promise<string> {
    const page = await this.fetch(confirmUrl, { headers: { Accept: "text/html" } });
    const html = await page.text();
    assert(page.status === 200, `GET ${new URL(confirmUrl).pathname} returned ${page.status}`, pageText(html));
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    assert(csrf, "no csrf token on the confirmation page", html.slice(0, 500));
    const res = await this.fetch(confirmUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, decision }),
    });
    const text = await res.text();
    assert(res.status < 400, `POST confirmation returned ${res.status}`, pageText(text));
    return text;
  }

  /**
   * A full OAuth sign-in like an MCP client does it: dynamic client
   * registration, authorization code + PKCE through the dev consent page, token.
   */
  async oauthToken(email: string, clientName = "skillshare e2e MCP client"): Promise<{ access_token: string; refresh_token?: string }> {
    const meta = (await (await fetch(`${this.origin}/.well-known/oauth-authorization-server`)).json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    const redirectUri = "http://127.0.0.1:53682/callback";
    const reg = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    assert(client_id, `registration failed (${reg.status})`);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorize = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: "code", client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "e2e" })) {
      authorize.searchParams.set(k, v);
    }
    const back = await this.authorize(authorize.toString(), email);
    const code = back.searchParams.get("code");
    assert(code && back.searchParams.get("state") === "e2e", "no code/state in the redirect", back.toString());
    const tokenRes = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id, code_verifier: verifier }),
    });
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token?: string };
    assert(tokenRes.ok && tokens.access_token, `token exchange failed (${tokenRes.status})`, tokens);
    return tokens;
  }
}

// ---------------------------------------------------------------------------
// CLI users

/** The client env vars that would move skill directories; never passed to the CLI. */
const LEAKY_ENV = /^(CLAUDE_CONFIG_DIR|CODEX_HOME|XDG_.*|PI_CODING_AGENT_DIR|OPENCODE_.*|SKILLSHARE_.*)$/;

/** One person running the built CLI with their own fake HOME and SKILLSHARE_HOME. */
export class CliUser {
  readonly name: string;
  readonly email: string;
  readonly origin: string;
  readonly home: string;
  readonly skillshareHome: string;
  readonly browser: Browser;

  constructor(name: string, email: string, root: string, origin: string) {
    this.name = name;
    this.email = email;
    this.origin = origin;
    this.home = join(root, `home-${name}`);
    this.skillshareHome = join(root, `skillshare-${name}`);
    this.browser = new Browser(origin);
  }

  /** A from-scratch environment: PATH (for node), the fake HOME, SKILLSHARE_HOME and no-browser. */
  env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: this.home,
      SKILLSHARE_HOME: this.skillshareHome,
      SKILLSHARE_NO_BROWSER: "1",
      TMPDIR: process.env.TMPDIR,
      LANG: "C.UTF-8",
      NO_COLOR: "1",
    };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    for (const key of Object.keys(env)) if (LEAKY_ENV.test(key) && key !== "SKILLSHARE_HOME" && key !== "SKILLSHARE_NO_BROWSER") delete env[key];
    return env;
  }

  async init(): Promise<void> {
    await mkdir(this.home, { recursive: true });
  }

  /** Runs `skillshare <args>`; with `json`, adds --json and parses stdout. */
  async cli(args: string[], opts: { json?: boolean; cwd?: string } = {}): Promise<RunResult & { json?: any }> {
    const res = await run(process.execPath, [CLI_BIN, ...args, ...(opts.json ? ["--json"] : [])], { env: this.env(), cwd: opts.cwd ?? this.home });
    if (!opts.json) return res;
    let json: unknown;
    try {
      json = res.stdout.trim() ? JSON.parse(res.stdout) : undefined;
    } catch {
      throw new Error(`skillshare ${args.join(" ")} --json printed non-JSON:\n${res.stdout}\n${res.stderr}`);
    }
    return { ...res, json };
  }

  /** Like `cli` but asserts exit code 0. */
  async ok(args: string[], opts: { json?: boolean; cwd?: string } = {}): Promise<RunResult & { json?: any }> {
    const res = await this.cli(args, opts);
    assert(res.code === 0, `skillshare ${args.join(" ")} exited ${res.code}`, `${res.stdout}\n${res.stderr}`);
    return res;
  }

  /**
   * Starts a long-running CLI command (e.g. one waiting for a confirmation) and
   * resolves `url` as soon as a complete output line matches `pattern`.
   */
  spawn(args: string[], pattern: RegExp): { url: Promise<string>; done: Promise<RunResult> } {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { env: this.env(), cwd: this.home, stdio: ["ignore", "pipe", "pipe"] });
    track(child);
    let stdout = "";
    let stderr = "";
    let resolveUrl!: (url: string) => void;
    let rejectUrl!: (error: Error) => void;
    const url = new Promise<string>((res, rej) => {
      resolveUrl = res;
      rejectUrl = rej;
    });
    // Progress goes to stdout in human mode and to stderr with --json: watch both.
    const check = () => {
      const m = pattern.exec(stderr) ?? pattern.exec(stdout);
      // Only lines that are complete, so a URL split across chunks is never cut short.
      if (m && /\s/.test((m.input ?? "").slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1))) resolveUrl(m[1] ?? m[0]);
    };
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      check();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      check();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    const done = new Promise<RunResult>((res) => {
      child.on("close", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`skillshare ${args.join(" ")} exited (${code}) before printing a URL:\n${stdout}\n${stderr}`));
        res({ code: code ?? 1, stdout, stderr });
      });
    });
    return { url, done };
  }

  /**
   * `skillshare login --no-browser`, with the browser step scripted: read the
   * authorize URL the CLI prints, submit the dev consent form as this user,
   * then follow the redirect to the CLI's loopback callback.
   */
  async login(): Promise<void> {
    const { url, done } = this.spawn(["login", "--server", this.origin, "--no-browser"], /(https?:\/\/\S+\/authorize\?\S+)/);
    const back = await this.browser.authorize(await url, this.email);
    assert(back.origin.startsWith("http://127.0.0.1:") && back.pathname === "/callback", "login redirect is not the CLI loopback", back.toString());
    const callback = await fetch(back);
    assert(callback.ok, `CLI callback returned ${callback.status}`);
    const res = await done;
    assert(res.code === 0, `skillshare login exited ${res.code}`, `${res.stdout}\n${res.stderr}`);
    assert(res.stdout.includes(`as ${this.email}`), "login did not report the signed-in user", res.stdout);
  }
}
