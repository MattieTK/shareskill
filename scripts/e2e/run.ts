/**
 * `pnpm e2e`: builds the CLI, starts the Worker locally (cf dev, dev auth,
 * fresh state, 127.0.0.1 only), runs scenario A (CLI) and scenario B (MCP),
 * stops the Worker and prints a summary. Exit code 0 only if every step passed.
 *
 *   pnpm e2e                    # everything
 *   pnpm e2e -- --only=a        # just one scenario (a | b)
 *   E2E_KEEP=1 pnpm e2e         # keep the temporary directory (logs, fake homes)
 *   E2E_PORT=8799 pnpm e2e      # fixed port instead of a free one
 */
import { rm } from "node:fs/promises";
import { CLI_BIN, makeRoot, REPO, results, run, startWorker, type WorkerHandle } from "./lib/harness.ts";
import { scenarioA } from "./scenario-a-cli.ts";
import { scenarioB } from "./scenario-b-mcp.ts";

const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length);

async function main(): Promise<number> {
  const root = await makeRoot();
  console.log(`skillshare e2e: working directory ${root}`);

  console.log("Building the CLI…");
  const build = await run("pnpm", ["--filter", "@skillshare/cli", "build"], { cwd: REPO });
  if (build.code !== 0) throw new Error(`CLI build failed:\n${build.stdout}\n${build.stderr}`);
  console.log(`  ${CLI_BIN}`);

  console.log("Starting the Worker (cf dev, dev auth, fresh local state)…");
  let worker: WorkerHandle | undefined;
  const stopWorker = async () => {
    await worker?.stop();
    worker = undefined;
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void stopWorker().finally(() => process.exit(130));
    });
  }
  let failed = false;
  try {
    worker = await startWorker(root);
    console.log(`  ${worker.origin} (log: ${worker.logFile})`);
    for (const [key, scenario] of [["a", scenarioA], ["b", scenarioB]] as const) {
      if (only && only !== key) continue;
      try {
        await scenario(root, worker.origin);
      } catch {
        failed = true; // already reported by the step; continue with the next scenario
      }
    }
  } finally {
    console.log("\nStopping the Worker…");
    await stopWorker();
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} steps passed${failed ? " (a scenario stopped at its first failure)" : ""}.`);
  for (const r of results.filter((x) => !x.ok)) console.log(`  FAILED  ${r.scenario}: ${r.name}`);
  if (process.env.E2E_KEEP || failed) console.log(`Kept ${root} (worker.log, fake homes).`);
  else await rm(root, { recursive: true, force: true });
  return failed || results.some((r) => !r.ok) ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exit(1);
  },
);

