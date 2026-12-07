/**
 * Scenario A: two people using only the CLI against the real Worker.
 *
 * alice publishes, shares with bob, publishes v2, makes it company-wide (browser
 * confirmation), transfers it to bob; bob installs it for Claude Code and Codex,
 * updates, and keeps his installed copy after the skill is deleted. Finally a
 * publish with a fake secret is blocked, acknowledged and confirmed.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { assert, assertEqual, CliUser, DOMAIN, Scenario } from "./lib/harness.ts";

export const SKILL = "e2e-sample-skill";

const skillMd = (version: string) => `---
name: ${SKILL}
description: Sample skill for the skillshare end-to-end run. Greets people politely (${version}).
license: MIT
---

# Sample skill (${version})

Follow [the guide](references/guide.md), then run \`scripts/hello.sh <name>\`.
`;

async function writeSkill(dir: string, version: string, extra: Record<string, string> = {}): Promise<void> {
  await mkdir(join(dir, "references"), { recursive: true });
  await mkdir(join(dir, "scripts"), { recursive: true });
  await writeFile(join(dir, "SKILL.md"), skillMd(version));
  await writeFile(join(dir, "references/guide.md"), `# Guide (${version})\n\n1. Be polite.\n2. Say hello.\n`);
  await writeFile(join(dir, "scripts/hello.sh"), `#!/bin/sh\necho "hello, \${1:-world} (${version})"\n`);
  await chmod(join(dir, "scripts/hello.sh"), 0o755);
  for (const [path, text] of Object.entries(extra)) await writeFile(join(dir, path), text);
}

export async function scenarioA(root: string, origin: string): Promise<void> {
  const s = new Scenario("A (CLI)");
  console.log("\nScenario A: CLI only");
  const alice = new CliUser("alice", `alice@${DOMAIN}`, root, origin);
  const bob = new CliUser("bob", `bob@${DOMAIN}`, root, origin);
  const id = `@alice/${SKILL}`;
  const srcDir = join(root, "src", SKILL);
  // The real home must never receive this skill.
  const realTargets = [join(homedir(), ".claude/skills", SKILL), join(homedir(), ".agents/skills", SKILL)];

  await s.step("isolation: the CLI uses the fake HOME and SKILLSHARE_HOME", async () => {
    for (const target of realTargets) assert(!existsSync(target), `${target} already exists in your real home; refusing to run`);
    await alice.init();
    await bob.init();
    const clients = await bob.ok(["clients"], { json: true });
    const dirs: string[] = clients.json.clients.flatMap((c: { user_dir: string; also_reads: { user: string[] }; hook: { file: string } }) => [
      c.user_dir,
      ...c.also_reads.user,
      c.hook.file,
    ]);
    assert(dirs.length >= 4, "expected the four supported clients", clients.json);
    for (const dir of dirs) assert(dir.startsWith(bob.home + "/"), `client path ${dir} is outside the fake HOME ${bob.home}`);
    const expected = { "claude-code": join(bob.home, ".claude/skills"), codex: join(bob.home, ".agents/skills") };
    for (const [client, dir] of Object.entries(expected)) {
      assertEqual(clients.json.clients.find((c: { id: string }) => c.id === client)?.user_dir, dir, `${client} user dir`);
    }
    s.note(`bob's HOME=${bob.home}, SKILLSHARE_HOME=${bob.skillshareHome}`);
  });

  await s.step("alice and bob sign in (login --no-browser, dev consent form scripted)", async () => {
    await alice.login();
    await bob.login();
    const me = await alice.ok(["whoami"], { json: true });
    assertEqual(me.json.handle, "alice", "alice's handle");
    const config = JSON.parse(await readFile(join(alice.skillshareHome, "config.json"), "utf8"));
    assert(config.auth?.refresh_token, "no refresh token stored");
    assertEqual((await stat(join(alice.skillshareHome, "config.json"))).mode & 0o777, 0o600, "config.json mode");
  });

  await s.step("A1 alice publishes a skill with a reference file and a script", async () => {
    await writeSkill(srcDir, "v1");
    const res = await alice.ok(["publish", srcDir, "--changelog", "First version"], { json: true });
    assertEqual(res.json.skill.id, id, "published id");
    assertEqual(res.json.version.version, 1, "version");
    assertEqual(res.json.skill.visibility, "private", "visibility");
    assertEqual(res.json.version.file_count, 3, "file count");
  });

  await s.step("A2 bob can't see it", async () => {
    const search = await bob.ok(["search", SKILL], { json: true });
    assertEqual(search.json.skills.length, 0, "bob's search results");
    const info = await bob.cli(["info", id], { json: true });
    assertEqual(info.code, 1, "info exit code");
    assertEqual(info.json.error.code, "not_found", "info error");
  });

  await s.step("A3 alice shares it with bob by email", async () => {
    // Grants only apply while visibility is "people" (a private skill keeps its grants dormant).
    const res = await alice.ok(["share", id, "--email", bob.email], { json: true });
    assertEqual(res.json.grants, [bob.email], "grants");
    assertEqual(res.json.skill.visibility, "people", "visibility");
    assertEqual(res.json.invite_status, { [bob.email]: "already_member" }, "invite status");
  });

  await s.step("A4 bob searches, gets info, installs for claude-code and codex", async () => {
    const search = await bob.ok(["search", "sample"], { json: true });
    assertEqual(search.json.skills.map((x: { id: string }) => x.id), [id], "search results");
    assertEqual(search.json.skills[0].access, "shared_with_you", "access");
    const info = await bob.ok(["info", id]);
    assert(info.stdout.includes("BEGIN SKILL.md (untrusted skill content"), "info shows SKILL.md between delimiters", info.stdout);
    assert(info.stdout.includes("scripts/hello.sh") && info.stdout.includes("executable"), "info lists the executable script", info.stdout);
    const install = await bob.ok(["install", id, "--client", "claude-code", "--client", "codex", "--yes"], { json: true });
    assertEqual(install.json.version, 1, "installed version");
    for (const dir of [join(bob.home, ".claude/skills", SKILL), join(bob.home, ".agents/skills", SKILL)]) {
      for (const file of ["SKILL.md", "references/guide.md", "scripts/hello.sh", ".skillshare.json"]) {
        assert(existsSync(join(dir, file)), `${join(dir, file)} is missing`);
      }
      const marker = JSON.parse(await readFile(join(dir, ".skillshare.json"), "utf8"));
      assertEqual([marker.id, marker.version, marker.server], [id, 1, origin], "marker");
      assert(((await stat(join(dir, "scripts/hello.sh"))).mode & 0o111) !== 0, "hello.sh is executable");
    }
    for (const target of realTargets) assert(!existsSync(target), `${target} was created in your real home`);
  });

  await s.step("A5 alice publishes v2", async () => {
    await writeSkill(srcDir, "v2", { "references/faq.md": "# FAQ\n\nNone yet.\n" });
    const res = await alice.ok(["publish", srcDir, "--changelog", "Second version: adds a FAQ"], { json: true });
    assertEqual(res.json.version.version, 2, "version");
  });

  await s.step("A6 bob runs update --check, then update", async () => {
    const check = await bob.ok(["update", "--check"], { json: true });
    assertEqual(check.json.updates.length, 1, "updates");
    assertEqual([check.json.updates[0].installed_version, check.json.updates[0].latest_version], [1, 2], "versions");
    assertEqual(check.json.updates[0].diff.added, ["references/faq.md"], "diff.added");
    const update = await bob.ok(["update", id, "--yes"], { json: true });
    assertEqual(update.json.updated[0].to, 2, "updated to");
    const md = await readFile(join(bob.home, ".agents/skills", SKILL, "SKILL.md"), "utf8");
    assert(md.includes("(v2)") && existsSync(join(bob.home, ".claude/skills", SKILL, "references/faq.md")), "v2 files on disk");
  });

  await s.step("A7 alice makes it company-wide, confirming in the browser (CLI polls, then retries)", async () => {
    const pending = alice.spawn(["share", id, "--visibility", "company", "--no-browser", "--json"], /Open this URL to confirm: (\S+)/);
    const url = await pending.url;
    assert(url.startsWith(`${origin}/confirm/`), `confirmation URL ${url} is not on ${origin}`);
    await alice.browser.login(alice.email);
    const page = await alice.browser.decide(url, "confirm");
    assert(/confirmed/i.test(page), "confirmation page did not say confirmed", page.slice(0, 400));
    const res = await pending.done;
    assertEqual(res.code, 0, `share exit code (stderr: ${res.stderr})`);
    assertEqual(JSON.parse(res.stdout).skill.visibility, "company", "visibility");
  });

  await s.step("A8 bob runs stats (not the owner); alice sees install counts", async () => {
    const bobStats = await bob.ok(["stats"], { json: true });
    assertEqual(bobStats.json.skills, [], "bob owns nothing");
    const bobSkill = await bob.cli(["stats", id], { json: true });
    assertEqual(bobSkill.json.error?.code, "forbidden", "bob's per-skill stats");
    const mine = await alice.ok(["stats"], { json: true });
    const stats = mine.json.skills.find((x: { id: string }) => x.id === id);
    assertEqual(stats.total_installs, 2, "total installs (one per client)");
    assertEqual(stats.by_version, [{ version: 2, installs: 2 }], "by version");
    assertEqual(
      [...stats.by_client].sort((a: { client: string }, b: { client: string }) => a.client.localeCompare(b.client)),
      [{ client: "claude-code", installs: 1 }, { client: "codex", installs: 1 }],
      "by client",
    );
  });

  await s.step("A9 alice transfers it to bob; bob accepts", async () => {
    const pending = alice.spawn(["transfer", id, "--to", bob.email, "--no-browser", "--json"], /Open this URL to confirm: (\S+)/);
    await alice.browser.decide(await pending.url, "confirm");
    const res = await pending.done;
    assertEqual(res.code, 0, `transfer exit code (stderr: ${res.stderr})`);
    const transfer = JSON.parse(res.stdout).transfer;
    assertEqual(transfer.status, "awaiting_recipient", "transfer status");
    const listed = await bob.ok(["transfers"], { json: true });
    assert(listed.json.transfers.some((t: { id: string; direction: string }) => t.id === transfer.id && t.direction === "incoming"), "bob sees the transfer", listed.json);
    const accepted = await bob.ok(["accept", transfer.id], { json: true });
    assertEqual(accepted.json.transfer.status, "accepted", "accepted");
    const mine = await bob.ok(["search", "--mine"], { json: true });
    assertEqual(mine.json.skills.map((x: { id: string }) => x.id), [id], "bob now owns it (id unchanged)");
  });

  await s.step("A10 bob deletes it with a confirmation; his installed copies stay", async () => {
    const first = await bob.cli(["delete", id, "--no-wait"], { json: true });
    assertEqual(first.code, 3, "delete --no-wait exit code (confirmation pending)");
    const { confirmation_id, url } = first.json.error.details;
    await bob.browser.login(bob.email);
    await bob.browser.decide(url, "confirm");
    const done = await bob.ok(["delete", id, `--confirmation=${confirmation_id}`], { json: true });
    assert(done.json.deleted === true && /not removed/.test(done.json.message), "delete response", done.json);
    for (const dir of [join(bob.home, ".claude/skills", SKILL), join(bob.home, ".agents/skills", SKILL)]) {
      assert(existsSync(join(dir, "SKILL.md")), `${dir} was removed`);
    }
    const check = await bob.ok(["update", "--check"], { json: true });
    assertEqual(check.json.updates, [], "no updates for a deleted skill");
    const gone = await alice.ok(["search", SKILL], { json: true });
    assertEqual(gone.json.skills, [], "deleted skill is not searchable");
  });

  await s.step("A11 a publish with a fake secret is blocked, then acknowledged and confirmed", async () => {
    const leaky = join(root, "src", "e2e-leaky-skill");
    await mkdir(leaky, { recursive: true });
    // Built by concatenation so no secret-shaped literal sits in the repo.
    const fakeToken = ["gh", "p_"].join("") + "Zx8Kq2LmN4pR7tV1wY3bC6dF9hJ0sA5gE2uI";
    await writeFile(join(leaky, "SKILL.md"), `---\nname: e2e-leaky-skill\ndescription: Skill with a fake secret for the end-to-end run.\n---\n\nUse the token in notes.md.\n`);
    await writeFile(join(leaky, "notes.md"), `GITHUB_TOKEN=${fakeToken}\n`);
    const blocked = await alice.cli(["publish", leaky], { json: true });
    assertEqual(blocked.code, 5, "blocked exit code");
    assertEqual(blocked.json.error.code, "secret_findings", "error code");
    const findings: { id: string; preview: string }[] = blocked.json.error.details.findings;
    assert(findings.length > 0, "no findings");
    assert(!JSON.stringify(blocked.json).includes(fakeToken) && !blocked.stderr.includes(fakeToken), "the secret was printed");
    const acks = findings.flatMap((f) => ["--ack", f.id]);
    const pending = alice.spawn(["publish", leaky, ...acks, "--no-browser", "--json"], /Open this URL to confirm: (\S+)/);
    await alice.browser.decide(await pending.url, "confirm");
    const res = await pending.done;
    assertEqual(res.code, 0, `publish --ack exit code (stderr: ${res.stderr})`);
    assertEqual(JSON.parse(res.stdout).skill.id, "@alice/e2e-leaky-skill", "published");
  });
}
