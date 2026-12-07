import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { saveConfig } from "../src/config.ts";
import { type FakeServer, loggedInConfig, startFakeServer } from "./fake-server.ts";
import { cli, makeCtx, skillMd } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
  await server.addSkill("@jane/mine", [{ path: "SKILL.md", data: enc(skillMd("mine")) }]);
  await server.addSkill("@jane/doomed", [{ path: "SKILL.md", data: enc(skillMd("doomed")) }]);
});
afterAll(() => server.close());
beforeEach(() => {
  server.state.confirmOutcome = "confirmed";
  server.state.confirmAfterPolls = 3;
});

async function setup() {
  const ctx = await makeCtx();
  await saveConfig(ctx, loggedInConfig(server));
  return ctx;
}

describe("confirmation flow", () => {
  it("share --visibility company: prints URL, opens browser, polls, retries with confirmation_id", async () => {
    const ctx = await setup();
    const r = await cli(ctx, "share", "@jane/mine", "--visibility", "company");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`Open this URL to confirm: ${server.url}/confirm/conf_[0-9a-f]+-token`));
    expect(ctx.opened).toHaveLength(1);
    expect(ctx.opened[0]).toMatch(/\/confirm\//);
    expect(r.stdout).toContain("is now company");
    const shares = server.state.requests.filter((q) => q.path === "/api/v1/skills/jane/mine/share");
    expect(shares).toHaveLength(2);
    expect(shares[0]!.body.confirmation_id).toBeUndefined();
    expect(shares[1]!.body.confirmation_id).toMatch(/^conf_/);
    const polls = server.state.requests.filter((q) => q.path.startsWith("/api/v1/confirmations/"));
    expect(polls.length).toBe(3);
  });

  it("--no-wait exits 3 with the URL and --confirmation resumes", async () => {
    const ctx = await setup();
    server.state.confirmAfterPolls = 1;
    const r = await cli(ctx, "delete", "@jane/doomed", "--no-wait", "--json");
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("confirmation_required");
    const { confirmation_id, url } = r.json.error.details;
    expect(url).toContain("/confirm/");
    expect(ctx.opened).toHaveLength(0);
    // The user confirms in the browser…
    server.state.confirmations.get(confirmation_id)!.status = "confirmed";
    const done = await cli(ctx, "delete", "@jane/doomed", "--confirmation", confirmation_id, "--json");
    expect(done.code, done.stdout).toBe(0);
    expect(done.json).toMatchObject({ deleted: true, id: "@jane/doomed" });
    expect(done.json.message).toMatch(/not removed/);
  });

  it("--confirmation=<id> resumes when the id starts with '-' (base64url ids can)", async () => {
    const ctx = await setup();
    // @jane/doomed is gone after the previous test; a company share also needs a confirmation.
    const r = await cli(ctx, "share", "@jane/mine", "--visibility", "company", "--no-wait", "--json");
    expect(r.code).toBe(3);
    const { confirmation_id } = r.json.error.details;
    const dashed = `-${confirmation_id}`;
    server.state.confirmations.set(dashed, { ...server.state.confirmations.get(confirmation_id)!, status: "confirmed" });
    expect(r.json.error.hint).toContain(`--confirmation=${confirmation_id}`);
    const done = await cli(ctx, "share", "@jane/mine", "--visibility", "company", `--confirmation=${dashed}`, "--json");
    expect(done.code, done.stdout).toBe(0);
    expect(done.json.skill.visibility).toBe("company");
  });

  it("a cancelled confirmation fails without retrying", async () => {
    const ctx = await setup();
    server.state.confirmOutcome = "cancelled";
    const r = await cli(ctx, "share", "@jane/mine", "--visibility", "company", "--json");
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("confirmation_cancelled");
  });

  it("--confirmation with a confirmation cancelled in the browser: the server's 200 {cancelled} fails cleanly", async () => {
    const ctx = await setup();
    const first = await cli(ctx, "share", "@jane/mine", "--visibility", "company", "--no-wait", "--json");
    expect(first.code).toBe(3);
    const { confirmation_id } = first.json.error.details;
    server.state.confirmations.get(confirmation_id)!.status = "cancelled";
    const r = await cli(ctx, "share", "@jane/mine", "--visibility", "company", "--confirmation", confirmation_id, "--json");
    expect(r.code, r.stdout).toBe(1);
    expect(r.json.error.code).toBe("confirmation_cancelled");
    expect(r.json.error.message).toMatch(/nothing was changed/);
  });

  it("gives up with exit 3 after the timeout while still pending", async () => {
    let now = 0;
    const ctx = await makeCtx({ now: () => now, sleep: async (ms) => void (now += ms), confirmationPollMs: 2_000, confirmationTimeoutMs: 10 * 60_000 });
    await saveConfig(ctx, loggedInConfig(server));
    server.state.confirmOutcome = "never";
    const r = await cli(ctx, "share", "@jane/mine", "--visibility", "company", "--json");
    expect(r.code).toBe(3);
    expect(r.json.error.code).toBe("confirmation_pending");
    expect(r.json.error.hint).toContain("--confirmation");
    expect(now).toBe(10 * 60_000);
  });
});

describe("stats", () => {
  it("with no id makes one GET /stats request (not one per skill)", async () => {
    const ctx = await setup();
    server.state.installs.push({ id: "@jane/mine", version: 1, client: "codex" }, { id: "@jane/mine", version: 1, client: "claude-code" });
    const before = server.state.requests.length;
    const r = await cli(ctx, "stats", "--json");
    expect(r.code, r.stderr).toBe(0);
    const paths = server.state.requests.slice(before).map((q) => `${q.method} ${q.path}`);
    expect(paths).toEqual(["GET /api/v1/stats"]);
    const mine = r.json.skills.find((s: { id: string }) => s.id === "@jane/mine");
    expect(mine).toMatchObject({ total_installs: 2, by_version: [{ version: 1, installs: 2 }] });
    expect(r.json.skills[0].id).toBe("@jane/mine"); // most installs first
  });
});
