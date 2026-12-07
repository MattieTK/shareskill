import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { isCompanyEmail, isEmailShaped, normalizeEmail } from "../config.ts";
import { userFromRow, type User } from "../context.ts";
import { first, type UserRow } from "../db.ts";
import { AppError } from "../errors.ts";
import { touchLastSeen, upsertUserOnLogin } from "./users.ts";

/**
 * Cloudflare Access edge authentication (self-hosted Access app with Managed OAuth).
 *
 * When ACCESS_TEAM_DOMAIN and ACCESS_EDGE_AUD are set, Cloudflare Access sits in
 * front of the Worker for both browser sessions and Managed OAuth clients,
 * authenticating users through the configured IdP (e.g. SAML) and forwarding a
 * signed JWT in the `Cf-Access-Jwt-Assertion` header. The Worker verifies that
 * JWT on every request (fail-closed) against the team's `/cdn-cgi/access/certs`
 * JWKS endpoint before resolving the user in D1.
 */

export interface AccessEdgeConfig {
	teamDomain: string;
	issuer: string;
	jwksUrl: string;
	aud: string;
}

export function accessEdgeConfig(env: Env): AccessEdgeConfig | null {
	const rawDomain = env.ACCESS_TEAM_DOMAIN?.trim();
	const aud = env.ACCESS_EDGE_AUD?.trim();
	if (!rawDomain || !aud) return null;
	const teamDomain = rawDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
	const issuer = `https://${teamDomain}`;
	return {
		teamDomain,
		issuer,
		jwksUrl: `${issuer}/cdn-cgi/access/certs`,
		aud,
	};
}

export class AccessEdgeAuthError extends Error {
	readonly status: 401 | 403;
	constructor(message: string, status: 401 | 403 = 401, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "AccessEdgeAuthError";
		this.status = status;
	}
}

const jwksCache = new Map<string, JWTVerifyGetKey>();

function remoteJwks(url: string): JWTVerifyGetKey {
	let jwks = jwksCache.get(url);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL(url));
		jwksCache.set(url, jwks);
	}
	return jwks;
}

export interface VerifiedAccessEdgeIdentity {
	email: string;
	name: string | null;
	subject: string;
}

/** Verifies a Cloudflare Access `Cf-Access-Jwt-Assertion` JWT. */
export async function verifyAccessEdgeJwt(
	config: AccessEdgeConfig,
	jwt: string,
	options?: { keys?: JWTVerifyGetKey },
): Promise<VerifiedAccessEdgeIdentity> {
	let payload;
	try {
		({ payload } = await jwtVerify(jwt, options?.keys ?? remoteJwks(config.jwksUrl), {
			issuer: config.issuer,
			audience: config.aud,
			algorithms: ["RS256", "ES256"],
			clockTolerance: 60,
			requiredClaims: ["exp", "iat", "sub"],
		}));
	} catch (error) {
		throw new AccessEdgeAuthError("Invalid Cloudflare Access JWT", 401, { cause: error });
	}
	if (typeof payload.email !== "string" || !isEmailShaped(normalizeEmail(payload.email))) {
		throw new AccessEdgeAuthError("Cloudflare Access JWT has no usable email claim", 401);
	}
	return {
		email: normalizeEmail(payload.email),
		name: typeof payload.name === "string" ? payload.name : null,
		subject: String(payload.sub),
	};
}

const requestEdgeUsers = new WeakMap<Request, User>();

export function setAccessEdgeUser(request: Request, user: User): void {
	requestEdgeUsers.set(request, user);
}

export function getAccessEdgeUser(request: Request): User | null {
	return requestEdgeUsers.get(request) ?? null;
}

/**
 * Authenticates a request via `Cf-Access-Jwt-Assertion`, enforces
 * `COMPANY_DOMAINS`, and returns the corresponding D1 user (creating one on
 * first login).
 */
export async function resolveAccessEdgeUser(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	config: AccessEdgeConfig,
	options?: { keys?: JWTVerifyGetKey },
): Promise<User> {
	const jwt = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
	if (!jwt) {
		throw new AccessEdgeAuthError("Missing Cloudflare Access JWT", 401);
	}
	const identity = await verifyAccessEdgeJwt(config, jwt, options);
	if (!isCompanyEmail(env, identity.email)) {
		throw new AccessEdgeAuthError("This email address is not in one of the company's domains.", 403);
	}

	const existing = await first<UserRow>(env.DB, "SELECT * FROM users WHERE email = ?", identity.email);
	if (existing) {
		const user = userFromRow(existing);
		ctx.waitUntil(touchLastSeen(env, user.id).catch(() => {}));
		return user;
	}

	try {
		const { user } = await upsertUserOnLogin(env, { email: identity.email, displayName: identity.name });
		return user;
	} catch (error) {
		if (error instanceof AppError && error.code === "forbidden") {
			throw new AccessEdgeAuthError(error.message, 403, { cause: error });
		}
		throw error;
	}
}
