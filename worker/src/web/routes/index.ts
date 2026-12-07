import type { Hono } from "hono";
import type { WebEnv } from "../app.ts";
import { admin } from "./admin.ts";
import { bundlesPages } from "./bundles.ts";
import { confirmPages } from "./confirm.ts";
import { landing } from "./landing.ts";

/**
 * Browser and other non-bearer routes, mounted at "/" on the default handler.
 * Add a file per area (e.g. admin.ts for /admin, confirm.ts for /confirm/:token,
 * bundles.ts for the signed /b/dl and /b/ul URLs) exporting a `Hono<WebEnv>`,
 * and list it here.
 */
export const webRoutes: Hono<WebEnv>[] = [landing, admin, bundlesPages, confirmPages];
