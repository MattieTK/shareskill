import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../src/context.ts";
import { run } from "../src/main.ts";

export interface TestCtx extends Ctx {
  out: string[];
  err: string[];
  opened: string[];
  prompts: string[];
  answers: string[];
}

export async function tempDir(prefix = "shareskill-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** A context with a fake home + SHARESKILL_HOME, empty PATH and captured output. */
export async function makeCtx(overrides: Partial<Ctx> & { envExtra?: Record<string, string> } = {}): Promise<TestCtx> {
  const root = await tempDir();
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const cwd = join(root, "work");
  await mkdir(cwd, { recursive: true });
  const ctx: TestCtx = {
    env: { HOME: home, SHARESKILL_HOME: join(root, "ss-home"), PATH: join(root, "bin"), ...(overrides.envExtra ?? {}) },
    cwd,
    home,
    platform: process.platform,
    out: [],
    err: [],
    opened: [],
    prompts: [],
    answers: [],
    stdout(t) {
      ctx.out.push(t);
    },
    stderr(t) {
      ctx.err.push(t);
    },
    interactive: false,
    fetch: globalThis.fetch.bind(globalThis),
    async openBrowser(url) {
      ctx.opened.push(url);
      return true;
    },
    async prompt(q) {
      ctx.prompts.push(q);
      return ctx.answers.shift() ?? "";
    },
    sleep: async () => {},
    now: () => Date.now(),
    confirmationPollMs: 1,
    confirmationTimeoutMs: 5_000,
    scriptPath: undefined,
    ...overrides,
  };
  delete (ctx as { envExtra?: unknown }).envExtra;
  return ctx;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  json: any;
}

export async function cli(ctx: TestCtx, ...argv: string[]): Promise<RunResult> {
  ctx.out.length = 0;
  ctx.err.length = 0;
  const code = await run(argv, ctx);
  const stdout = ctx.out.join("");
  let json: unknown;
  if (argv.includes("--json")) {
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
  }
  return { code, stdout, stderr: ctx.err.join(""), json };
}

/** Writes a skill folder `<parent>/<name>/` with SKILL.md and extra files. */
export async function writeSkill(parent: string, name: string, extra: Record<string, string> = {}, description = "A test skill that does useful things for tests."): Promise<string> {
  const dir = join(parent, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo the thing.\n`);
  for (const [path, content] of Object.entries(extra)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

export function skillMd(name: string, description = "A test skill that does useful things for tests."): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo the thing.\n`;
}

/** Fake "GitHub token" that core's scanner flags (assembled so this file isn't a finding itself). */
export const FAKE_SECRET = ["ghp", "_", "R8x2Lq9ZtV4mN7bK3wP6yH1sD5fG0jC8aQ2e"].join("");
