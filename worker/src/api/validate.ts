import type { Context } from "hono";
import type { z } from "zod";
import { AppError } from "../errors.ts";

/**
 * Parses and validates request input with a zod schema (use the schemas from
 * `@skillshare/core/api` where they exist). Failures become a 400
 * `invalid_request` with the zod issues in `details`.
 *
 *   const body = await parseJson(c, ShareSkillRequest);
 *   const query = parseQuery(c, SearchQuery);
 */
export async function parseJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		throw new AppError("invalid_request", "Request body must be JSON");
	}
	return parseWith(schema, body);
}

/** JSON body that may be empty (treated as `{}`), e.g. on DELETE or action endpoints. */
export async function parseOptionalJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
	const text = await c.req.text();
	if (!text.trim()) return parseWith(schema, {});
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new AppError("invalid_request", "Request body must be JSON");
	}
	return parseWith(schema, body);
}

export function parseQuery<S extends z.ZodType>(c: Context, schema: S): z.infer<S> {
	return parseWith(schema, c.req.query());
}

export function parseWith<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
	const result = schema.safeParse(value);
	if (!result.success) {
		throw new AppError("invalid_request", "Invalid request", {
			details: result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message, code: issue.code })),
		});
	}
	return result.data;
}
