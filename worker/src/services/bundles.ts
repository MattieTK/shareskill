import { DEFAULT_BUNDLE_LIMITS } from "@skillshare/core";
import { base64UrlDecode, base64UrlEncode } from "../auth/crypto.ts";
import { AppError } from "../errors.ts";

/**
 * Bundle storage in R2 and the signed `/b/dl/<token>` and `/b/ul/<token>` URLs
 * (docs/SPEC.md §6).
 *
 * Tokens are `<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`, keyed with
 * BUNDLE_URL_SIGNING_KEY. The claims carry a purpose ("dl" | "ul") that is
 * part of the signed bytes, so an upload token can never be used as a
 * download token or vice versa.
 *
 * - Download tokens bind user, skill (row id), version, sha256 and expiry. The
 *   `/b/dl` handler re-checks that the skill is still visible to that user.
 * - Upload tokens bind user, upload slot and expiry. They are single-use: the
 *   first PUT creates the staged object with an R2 "only if absent" condition,
 *   so a replay (or a concurrent second PUT) fails.
 *
 * Upload slots live in R2 only (no D1 table):
 *   uploads/<upload_id>/slot.json     {user_id, created_at, upload_expires_at, finalize_expires_at, size_bytes?, sha256?}
 *   uploads/<upload_id>/bundle.tar.gz the PUT body (≤ 5 MiB), once uploaded
 * R2 is strongly consistent and supports conditional puts, which is all the
 * single-use guarantee needs. Finalize deletes both objects on success or on a
 * validation failure; a slot blocked by secret findings is kept so the caller
 * can re-finalize with `acknowledge_findings` until `finalize_expires_at`.
 * Abandoned slots should be cleaned up with an R2 lifecycle rule on the
 * `uploads/` prefix (e.g. delete after 1 day); they are useless after expiry.
 */

export const TOKEN_TTL_SECONDS = 5 * 60;
/** How long an uploaded slot can be finalized (covers a browser confirmation round trip). */
export const UPLOAD_FINALIZE_TTL_SECONDS = 60 * 60;
export const MAX_UPLOAD_BYTES = DEFAULT_BUNDLE_LIMITS.maxCompressedBytes;

export interface DownloadClaims {
	p: "dl";
	/** User id the URL was issued to. */
	u: string;
	/** skills.id */
	s: string;
	v: number;
	/** sha256 of the stored bundle. */
	h: string;
	/** Expiry, epoch seconds. */
	exp: number;
}

export interface UploadClaims {
	p: "ul";
	u: string;
	/** Upload slot id. */
	id: string;
	exp: number;
}

export type BundleClaims = DownloadClaims | UploadClaims;

const encoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function signingKey(env: Env): Promise<CryptoKey> {
	const secret = env.BUNDLE_URL_SIGNING_KEY;
	if (!secret) throw new AppError("internal", "BUNDLE_URL_SIGNING_KEY is not configured");
	let key = keyCache.get(secret);
	if (!key) {
		key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
		keyCache.set(secret, key);
	}
	return key;
}

function signedBytes(payload: string): Uint8Array {
	return encoder.encode(`skillshare-bundle-url-v1.${payload}`);
}

export function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/** Signs claims into a URL-safe token. Exported for tests (e.g. to mint an expired token). */
export async function signBundleToken(env: Env, claims: BundleClaims): Promise<string> {
	const payload = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
	const signature = await crypto.subtle.sign("HMAC", await signingKey(env), signedBytes(payload));
	return `${payload}.${base64UrlEncode(signature)}`;
}

/**
 * Verifies signature, purpose and expiry. Throws `forbidden` for anything
 * malformed or tampered with and `gone` for an expired token.
 */
export async function verifyBundleToken<P extends BundleClaims["p"]>(
	env: Env,
	token: string,
	purpose: P,
	now = nowSeconds(),
): Promise<Extract<BundleClaims, { p: P }>> {
	const invalid = new AppError("forbidden", "Invalid or tampered link");
	const [payload, signature, ...rest] = token.split(".");
	if (!payload || !signature || rest.length > 0 || payload.length > 2048) throw invalid;
	let ok = false;
	try {
		ok = await crypto.subtle.verify("HMAC", await signingKey(env), base64UrlDecode(signature), signedBytes(payload));
	} catch (error) {
		if (error instanceof AppError) throw error;
		throw invalid;
	}
	if (!ok) throw invalid;
	let claims: BundleClaims;
	try {
		claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))) as BundleClaims;
	} catch {
		throw invalid;
	}
	if (claims.p !== purpose || typeof claims.u !== "string" || typeof claims.exp !== "number") throw invalid;
	if (claims.exp <= now) throw new AppError("gone", "This link has expired; request a new one");
	return claims as Extract<BundleClaims, { p: P }>;
}

export function bundleKey(skillId: string, version: number, sha256: string): string {
	return `bundles/${skillId}/${version}/${sha256}.tar.gz`;
}

/** Absolute signed download URL; `origin` is `AppContext.origin`. */
export function downloadUrl(origin: string, token: string): string {
	return `${origin}/b/dl/${token}`;
}

/** Absolute signed upload URL; `origin` is `AppContext.origin`. */
export function uploadUrl(origin: string, token: string): string {
	return `${origin}/b/ul/${token}`;
}

/** Issues a 5-minute download URL bound to the caller, skill row, version and sha256. */
export async function issueDownloadUrl(
	env: Env,
	input: { origin: string; userId: string; skillId: string; version: number; sha256: string },
): Promise<{ url: string; expires_at: string }> {
	const exp = nowSeconds() + TOKEN_TTL_SECONDS;
	const token = await signBundleToken(env, { p: "dl", u: input.userId, s: input.skillId, v: input.version, h: input.sha256, exp });
	return { url: downloadUrl(input.origin, token), expires_at: new Date(exp * 1000).toISOString() };
}

// ---------------------------------------------------------------------------
// Upload slots

export interface UploadSlot {
	user_id: string;
	created_at: string;
	upload_expires_at: string;
	finalize_expires_at: string;
	/** Optional hints from the client, enforced on PUT. */
	size_bytes?: number;
	sha256?: string;
}

function slotKey(uploadId: string): string {
	return `uploads/${uploadId}/slot.json`;
}

export function stagedBundleKey(uploadId: string): string {
	return `uploads/${uploadId}/bundle.tar.gz`;
}

const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUploadId(value: string): boolean {
	return UPLOAD_ID_RE.test(value);
}

export async function writeUploadSlot(env: Env, uploadId: string, slot: UploadSlot): Promise<void> {
	await env.BUNDLES.put(slotKey(uploadId), JSON.stringify(slot), { httpMetadata: { contentType: "application/json" } });
}

export async function readUploadSlot(env: Env, uploadId: string): Promise<UploadSlot | null> {
	if (!isUploadId(uploadId)) return null;
	const object = await env.BUNDLES.get(slotKey(uploadId));
	if (!object) return null;
	try {
		return (await object.json()) as UploadSlot;
	} catch {
		return null;
	}
}

export async function deleteUploadSlot(env: Env, uploadId: string): Promise<void> {
	await env.BUNDLES.delete([stagedBundleKey(uploadId), slotKey(uploadId)]);
}

export async function issueUploadUrl(env: Env, input: { origin: string; userId: string; uploadId: string }): Promise<{ url: string; expires_at: string }> {
	const exp = nowSeconds() + TOKEN_TTL_SECONDS;
	const token = await signBundleToken(env, { p: "ul", u: input.userId, id: input.uploadId, exp });
	return { url: uploadUrl(input.origin, token), expires_at: new Date(exp * 1000).toISOString() };
}

/**
 * Reads a request body into memory, refusing more than `max` bytes (checked
 * against Content-Length up front and while streaming).
 */
export async function readBodyCapped(request: Request, max: number): Promise<Uint8Array> {
	const declared = request.headers.get("Content-Length");
	if (declared !== null && Number(declared) > max) {
		throw new AppError("payload_too_large", `Bundles are limited to ${max} bytes compressed`);
	}
	if (!request.body) return new Uint8Array(0);
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => {});
			throw new AppError("payload_too_large", `Bundles are limited to ${max} bytes compressed`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
