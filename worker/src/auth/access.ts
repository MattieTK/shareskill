import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { isEmailShaped, normalizeEmail } from "../config.ts";

/**
 * Cloudflare Access as the upstream OIDC provider ("Access for SaaS" OIDC app).
 * Endpoints come from the ACCESS_* secrets; the issuer is the token endpoint
 * without its trailing "/token"
 * (https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<client_id>).
 */

export interface AccessConfig {
	clientId: string;
	clientSecret: string;
	authorizationUrl: string;
	tokenUrl: string;
	jwksUrl: string;
	issuer: string;
}

export function accessConfig(env: Env): AccessConfig {
	const missing = (
		["ACCESS_CLIENT_ID", "ACCESS_CLIENT_SECRET", "ACCESS_AUTHORIZATION_URL", "ACCESS_TOKEN_URL", "ACCESS_JWKS_URL"] as const
	).filter((name) => !env[name]);
	if (missing.length) throw new Error(`Access login is not configured: missing ${missing.join(", ")}`);
	return {
		clientId: env.ACCESS_CLIENT_ID,
		clientSecret: env.ACCESS_CLIENT_SECRET,
		authorizationUrl: env.ACCESS_AUTHORIZATION_URL,
		tokenUrl: env.ACCESS_TOKEN_URL,
		jwksUrl: env.ACCESS_JWKS_URL,
		issuer: env.ACCESS_TOKEN_URL.replace(/\/token\/?$/, ""),
	};
}

/** The single upstream callback registered in the Access app: `<origin>/callback`. */
export function upstreamRedirectUri(origin: string): string {
	return `${origin}/callback`;
}

export function buildAuthorizeUrl(
	config: AccessConfig,
	params: { redirectUri: string; state: string; nonce: string; codeChallenge: string },
): string {
	const url = new URL(config.authorizationUrl);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", config.clientId);
	url.searchParams.set("redirect_uri", params.redirectUri);
	url.searchParams.set("scope", "openid email profile");
	url.searchParams.set("state", params.state);
	url.searchParams.set("nonce", params.nonce);
	url.searchParams.set("code_challenge", params.codeChallenge);
	url.searchParams.set("code_challenge_method", "S256");
	return url.toString();
}

export class UpstreamAuthError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "UpstreamAuthError";
	}
}

/** Exchanges the authorization code at the Access token endpoint; returns the raw id_token. */
export async function exchangeCode(
	config: AccessConfig,
	params: { code: string; redirectUri: string; codeVerifier: string },
): Promise<string> {
	const response = await fetch(config.tokenUrl, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: params.code,
			redirect_uri: params.redirectUri,
			client_id: config.clientId,
			client_secret: config.clientSecret,
			code_verifier: params.codeVerifier,
		}),
	});
	if (!response.ok) {
		throw new UpstreamAuthError(`Access token endpoint returned ${response.status}`);
	}
	const body = (await response.json()) as { id_token?: unknown };
	if (typeof body.id_token !== "string") throw new UpstreamAuthError("Access token response has no id_token");
	return body.id_token;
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

export interface VerifiedIdentity {
	email: string;
	name: string | null;
	subject: string;
}

/**
 * Verifies the id_token's signature against the Access JWKS and its `iss`,
 * `aud` (our client ID), `exp`/`nbf` (60 s leeway) and `nonce`, then returns
 * the normalized email. The COMPANY_DOMAINS check happens in upsertUserOnLogin.
 */
export async function verifyIdToken(
	config: AccessConfig,
	idToken: string,
	options: { nonce: string; keys?: JWTVerifyGetKey },
): Promise<VerifiedIdentity> {
	let payload;
	try {
		({ payload } = await jwtVerify(idToken, options.keys ?? remoteJwks(config.jwksUrl), {
			issuer: config.issuer,
			audience: config.clientId,
			algorithms: ["RS256", "ES256", "PS256", "EdDSA"],
			clockTolerance: 60,
			requiredClaims: ["exp", "iat", "sub"],
		}));
	} catch (error) {
		throw new UpstreamAuthError("id_token verification failed", { cause: error });
	}
	if (payload.nonce !== options.nonce) throw new UpstreamAuthError("id_token nonce mismatch");
	if (typeof payload.email !== "string" || !isEmailShaped(normalizeEmail(payload.email))) {
		throw new UpstreamAuthError("id_token has no usable email claim");
	}
	if (payload.email_verified === false) throw new UpstreamAuthError("id_token email is not verified");
	return {
		email: normalizeEmail(payload.email),
		name: typeof payload.name === "string" ? payload.name : null,
		subject: String(payload.sub),
	};
}
