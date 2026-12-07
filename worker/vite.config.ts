import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

/**
 * Dev-server-only overrides, used by the end-to-end run (scripts/e2e) so it
 * never touches your own local state or `.dev.vars`:
 * - SKILLSHARE_DEV_STATE_DIR: where local D1/KV/R2/DO state lives (default
 *   `.cloudflare/state`). Apply migrations there with
 *   `cf d1 migrations apply <id> --local --persist-to <dir>`.
 * - SKILLSHARE_DEV_VARS_DIR: the directory `.dev.vars` is read from (Vite's
 *   `envDir`; default: this directory).
 * Neither affects `cf build` / `cf deploy`.
 */
const stateDir = process.env.SKILLSHARE_DEV_STATE_DIR;
const varsDir = process.env.SKILLSHARE_DEV_VARS_DIR;

export default defineConfig({
	plugins: [cloudflare(stateDir ? { persistState: { path: stateDir } } : {})],
	...(varsDir ? { envDir: varsDir } : {}),
	// Dev server only (`cf dev`): listen on all interfaces so other machines on
	// the tailnet can reach it, and accept *.ts.net Host headers.
	server: {
		host: "0.0.0.0",
		allowedHosts: [".ts.net"],
	},
	preview: {
		host: "0.0.0.0",
		allowedHosts: [".ts.net"],
	},
});
