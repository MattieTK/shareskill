// Bundles the CLI (with @skillshare/core, zod and ../skills/skillshare/SKILL.md as text) into one ESM file: dist/skillshare.mjs.
import { build } from "esbuild";
import { chmod, readFile } from "node:fs/promises";

const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
const outfile = "dist/skillshare.mjs";

await build({
  entryPoints: ["src/cli.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "#!/usr/bin/env node" },
  loader: { ".md": "text" },
  define: { __SKILLSHARE_VERSION__: JSON.stringify(pkg.version) },
  legalComments: "none",
  logLevel: "warning",
});
await chmod(outfile, 0o755);
console.log(`built ${outfile}`);
