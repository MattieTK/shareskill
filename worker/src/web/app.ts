import { Hono } from "hono";
import { errorBody, toAppError } from "../errors.ts";
import { authRoutes } from "./auth-routes.ts";
import { errorPage } from "./html.ts";
import { webRoutes } from "./routes/index.ts";

export type WebEnv = { Bindings: Env };

/**
 * Everything that is not a bearer-protected API: the OAuth provider hands
 * these requests to us as its `defaultHandler` (the provider itself answers
 * /oauth/token, /oauth/register and the /.well-known/ metadata first).
 * Browser pages use `requireBrowserUser()` from src/auth/session.ts.
 */
export const webApp = new Hono<WebEnv>();

webApp.route("/", authRoutes);
for (const routes of webRoutes) webApp.route("/", routes);

webApp.notFound((c) => {
	const accept = c.req.header("Accept") ?? "";
	if (accept.includes("text/html")) return errorPage(404, "Not found", "There is nothing here.");
	return c.json(errorBody("not_found", "Not found"), 404);
});

webApp.onError((error, c) => {
	const appError = toAppError(error);
	const accept = c.req.header("Accept") ?? "";
	if (accept.includes("text/html")) return errorPage(appError.status, "Something went wrong", appError.message);
	return c.json(appError.toBody(), appError.status as 500);
});
