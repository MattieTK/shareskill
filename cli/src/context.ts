import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";

/**
 * Everything the CLI touches in the outside world, so tests can run commands
 * in-process with a fake home, fake env, captured output and a fake browser.
 */
export interface Ctx {
  env: Record<string, string | undefined>;
  cwd: string;
  /** Home directory (from `HOME`/`USERPROFILE` in `env`, else the OS). */
  home: string;
  platform: NodeJS.Platform;
  stdout(text: string): void;
  stderr(text: string): void;
  /** True when both stdin and stdout are terminals (we may prompt). */
  interactive: boolean;
  fetch: typeof fetch;
  /** Best-effort: open a URL in the user's browser. Resolves false if that was not possible. */
  openBrowser(url: string): Promise<boolean>;
  /** Ask a question on the terminal (only called when `interactive`). */
  prompt(question: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Confirmation polling interval / overall timeout (ms). */
  confirmationPollMs: number;
  confirmationTimeoutMs: number;
  /** Absolute path of the running CLI script (used to build hook commands when `shareskill` is not on PATH). */
  scriptPath: string | undefined;
}

export function openBrowserCommand(platform: NodeJS.Platform, url: string): { cmd: string; args: string[] } {
  if (platform === "darwin") return { cmd: "open", args: [url] };
  if (platform === "win32") return { cmd: "cmd", args: ["/c", "start", '""', url.replace(/&/g, "^&")] };
  return { cmd: "xdg-open", args: [url] };
}

function realOpenBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const { cmd, args } = openBrowserCommand(process.platform, url);
      const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

export function realContext(): Ctx {
  const env = process.env;
  return {
    env,
    cwd: process.cwd(),
    home: env.HOME || env.USERPROFILE || homedir(),
    platform: process.platform,
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    fetch: globalThis.fetch.bind(globalThis),
    // SHARESKILL_NO_BROWSER=1: never launch a browser (headless machines, agents, the e2e run); URLs are still printed.
    openBrowser: env.SHARESKILL_NO_BROWSER ? async () => false : realOpenBrowser,
    async prompt(question) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    confirmationPollMs: 2_000,
    confirmationTimeoutMs: 10 * 60_000,
    scriptPath: process.argv[1],
  };
}

/** y/N prompt; returns `fallback` when not interactive. */
export async function confirmPrompt(ctx: Ctx, question: string, fallback: boolean): Promise<boolean> {
  if (!ctx.interactive) return fallback;
  const answer = (await ctx.prompt(`${question} [y/N] `)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
