import { Hono } from "hono";
import { getProfile } from "../../services/profile.ts";
import type { ApiEnv } from "../app.ts";

export const me = new Hono<ApiEnv>();

/** GET /api/v1/me → Profile (src/services/profile.ts). */
me.get("/me", async (c) => c.json(await getProfile(c.var.ctx)));
