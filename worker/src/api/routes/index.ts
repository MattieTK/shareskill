import type { ApiApp } from "../app.ts";
import { me } from "./me.ts";
import { sharingRoutes } from "./sharing.ts";
import { skillsRoutes } from "./skills.ts";

/**
 * REST route modules, mounted under /api/v1 behind the bearer-auth
 * middleware. Add one file per area exporting a `Hono<ApiEnv>` whose paths are
 * relative to /api/v1 (e.g. `skills.get("/skills", ...)`), and list it here.
 */
export const apiRoutes: ApiApp[] = [me, skillsRoutes, sharingRoutes];
