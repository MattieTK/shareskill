import { Hono } from "hono";
import { serviceOrigin } from "../auth/dev.ts";
import { isAuthProps, loadUser, touchLastSeen } from "../auth/users.ts";
import { createAppContext, type AppContext, type User } from "../context.ts";
import { AppError, errorBody, toAppError } from "../errors.ts";
import { apiRoutes } from "./routes/index.ts";

export type ApiEnv = {
	Bindings: Env;
	Variables: {
		/** AppContext for services: `{ env, user, db }`. */
		ctx: AppContext;
		user: User;
	};
};

export type ApiApp = Hono<ApiEnv>;

/**
 * REST API for the CLI at /api/v1 (docs/SPEC.md §9.2). The OAuth provider has
 * already validated the bearer token before a request gets here and passes
 * the grant's props in the ExecutionContext; this middleware turns them into
 * an AppContext. Errors are always `{error: {code, message, details?}}`.
 */
export const apiApp = new Hono<ApiEnv>().basePath("/api/v1");

apiApp.use("*", async (c, next) => {
	const props = (c.executionCtx as ExecutionContext & { props?: unknown }).props;
	if (!isAuthProps(props)) throw new AppError("unauthorized", "Missing or invalid access token");
	const user = await loadUser(c.env, props.userId);
	if (!user) throw new AppError("unauthorized", "This account no longer exists; sign in again");
	c.set("user", user);
	c.set("ctx", createAppContext(c.env, user, serviceOrigin(c.req.raw, c.env)));
	c.executionCtx.waitUntil(touchLastSeen(c.env, user.id).catch(() => {}));
	await next();
});

for (const routes of apiRoutes) apiApp.route("/", routes);

apiApp.notFound((c) => c.json(errorBody("not_found", `No route for ${c.req.method} ${new URL(c.req.url).pathname}`), 404));

apiApp.onError((error, c) => {
	const appError = toAppError(error);
	return c.json(appError.toBody(), appError.status as 400);
});
