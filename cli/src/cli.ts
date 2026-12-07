// Executable entry point (bundled to dist/shareskill.mjs).
import { realContext } from "./context.ts";
import { run } from "./main.ts";

run(process.argv.slice(2), realContext()).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
