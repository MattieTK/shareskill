import { readFile, stat } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/config.ts";
import { configPath } from "../src/paths.ts";
import { type FakeServer, ME, startFakeServer } from "./fake-server.ts";
import { cli, makeCtx, type TestCtx } from "./helpers.ts";

let server: FakeServer;
beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(() => server.close());

/** Plays the browser: follow /authorize's redirect to the CLI's loopback callback. */
function browser(ctx: TestCtx, tamperState = false) {
  ctx.openBrowser = async (url) => {
    ctx.opened.push(url);
    setTimeout(async () => {
      const res = await fetch(url, { redirect: "manual" });
      let location = res.headers.get("location")!;
      if (tamperState) location = location.replace(/state=[^&]+/, "state=evil");
      await fetch(location);
    }, 10);
    return true;
  };
}

describe("login", () => {
  it("registers, runs authorization code + PKCE via loopback, stores tokens 0600, never prints them", async () => {
    const ctx = await makeCtx();
    browser(ctx);
    const r = await cli(ctx, "login", "--server", server.url);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Signed in to ${server.url} as ${ME.email}`);
    const authorize = new URL(ctx.opened[0]!);
    expect(authorize.pathname).toBe("/authorize");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("resource")).toBe(new URL(server.url).origin);
    expect(authorize.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const tokenReq = server.state.requests.find((q) => q.path === "/oauth/token")!;
    expect(tokenReq.body).toMatchObject({ resource: new URL(server.url).origin });
    const reg = server.state.requests.find((q) => q.path === "/oauth/register")!;
    expect(reg.body).toMatchObject({ redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" });

    const cfg = await loadConfig(ctx);
    expect(cfg.server).toBe(server.url);
    expect(cfg.auth?.access_token).toMatch(/^at_/);
    expect(cfg.auth?.refresh_token).toMatch(/^rt_/);
    expect((await stat(configPath(ctx))).mode & 0o777).toBe(0o600);
    expect(r.stdout + r.stderr).not.toContain(cfg.auth!.access_token);
    expect(r.stdout + r.stderr).not.toContain(cfg.auth!.refresh_token!);

    const who = await cli(ctx, "whoami", "--json");
    expect(who.json).toMatchObject({ email: ME.email, handle: ME.handle, server: server.url });
    expect(who.stdout).not.toContain(cfg.auth!.access_token);
  });

  it("rejects a callback with the wrong state", async () => {
    const ctx = await makeCtx();
    browser(ctx, true);
    const r = await cli(ctx, "login", "--server", server.url, "--json");
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("oauth_state_mismatch");
    expect((await loadConfig(ctx)).auth).toBeUndefined();
  });

  it("refreshes an expired access token and persists the new one", async () => {
    const ctx = await makeCtx();
    browser(ctx);
    expect((await cli(ctx, "login", "--server", server.url)).code).toBe(0);
    const cfg = await loadConfig(ctx);
    const oldAccess = cfg.auth!.access_token;
    server.state.tokens.delete(oldAccess); // server-side expiry
    cfg.auth!.expires_at = new Date(Date.now() - 1000).toISOString();
    await saveConfig(ctx, cfg);
    const r = await cli(ctx, "whoami", "--json");
    expect(r.code, r.stdout).toBe(0);
    const after = await loadConfig(ctx);
    expect(after.auth!.access_token).not.toBe(oldAccess);
    expect(server.state.tokens.has(after.auth!.access_token)).toBe(true);
  });

  it("asks to log in again when refresh fails", async () => {
    const ctx = await makeCtx();
    await saveConfig(ctx, { server: server.url, auth: { server: server.url, client_id: "c", access_token: "bogus", refresh_token: "bogus" } });
    const r = await cli(ctx, "whoami", "--json");
    expect(r.code).toBe(4);
    expect(r.json.error.code).toBe("session_expired");
    expect(r.json.error.hint).toContain("shareskill login");
  });

  it("logout removes tokens", async () => {
    const ctx = await makeCtx();
    await saveConfig(ctx, { server: server.url, auth: { server: server.url, client_id: "c", access_token: "x" } });
    expect((await cli(ctx, "logout")).code).toBe(0);
    const raw = JSON.parse(await readFile(configPath(ctx), "utf8"));
    expect(raw.auth).toBeUndefined();
    expect(raw.server).toBe(server.url);
  });
});
