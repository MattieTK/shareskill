/**
 * One error type for the whole Worker. Services throw `AppError`; the REST
 * layer turns it into `{error: {code, message, details?}}` with `status`
 * (docs/SPEC.md §9.2) and the MCP layer into an `isError` tool result with the
 * same body. Anything else thrown is reported as a 500 `internal` error
 * without leaking its message.
 */

export type ErrorCode =
	| "invalid_request"
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "conflict"
	| "gone"
	| "payload_too_large"
	| "rate_limited"
	| "validation_failed"
	| "secrets_found"
	| "confirmation_required"
	| "internal";

const DEFAULT_STATUS: Record<ErrorCode, number> = {
	invalid_request: 400,
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	gone: 410,
	payload_too_large: 413,
	rate_limited: 429,
	validation_failed: 422,
	secrets_found: 422,
	confirmation_required: 409,
	internal: 500,
};

export interface ErrorBody {
	error: { code: ErrorCode | (string & {}); message: string; details?: unknown };
}

export class AppError extends Error {
	readonly code: ErrorCode;
	readonly status: number;
	readonly details?: unknown;

	constructor(code: ErrorCode, message: string, options: { status?: number; details?: unknown; cause?: unknown } = {}) {
		super(message, { cause: options.cause });
		this.name = "AppError";
		this.code = code;
		this.status = options.status ?? DEFAULT_STATUS[code];
		this.details = options.details;
	}

	toBody(): ErrorBody {
		return errorBody(this.code, this.message, this.details);
	}
}

export function errorBody(code: ErrorCode | (string & {}), message: string, details?: unknown): ErrorBody {
	return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}

/** Normalizes anything thrown into an AppError. Unknown errors are logged and become `internal`. */
export function toAppError(error: unknown): AppError {
	if (error instanceof AppError) return error;
	console.error("Unhandled error", error);
	return new AppError("internal", "Internal error", { cause: error });
}

export function errorResponse(error: unknown, headers?: HeadersInit): Response {
	const appError = toAppError(error);
	return Response.json(appError.toBody(), { status: appError.status, headers });
}

/** Shorthands for the common cases. */
export const errors = {
	invalid: (message: string, details?: unknown) => new AppError("invalid_request", message, { details }),
	unauthorized: (message = "Authentication required") => new AppError("unauthorized", message),
	forbidden: (message = "Forbidden") => new AppError("forbidden", message),
	notFound: (message = "Not found") => new AppError("not_found", message),
	conflict: (message: string, details?: unknown) => new AppError("conflict", message, { details }),
	rateLimited: (message: string, details?: unknown) => new AppError("rate_limited", message, { details }),
};
