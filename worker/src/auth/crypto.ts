/** Small Web Crypto helpers shared by the session cookie, PKCE and later signed URLs. */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array | ArrayBuffer): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = "";
	for (const byte of view) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Uint8Array {
	const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

/** URL-safe random token with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
	const buf = new Uint8Array(bytes);
	crypto.getRandomValues(buf);
	return base64UrlEncode(buf);
}

export async function sha256Base64Url(value: string): Promise<string> {
	return base64UrlEncode(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
	const data = typeof value === "string" ? encoder.encode(value) : value;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** PKCE S256 pair (RFC 7636). */
export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
	const verifier = randomToken(32);
	return { verifier, challenge: await sha256Base64Url(verifier) };
}

/** Constant-time string comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
	const left = encoder.encode(a);
	const right = encoder.encode(b);
	let diff = left.length ^ right.length;
	for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
	return diff === 0;
}

const keyCache = new Map<string, Promise<CryptoKey>>();

/**
 * AES-256-GCM key derived with HKDF-SHA256 from a secret and a purpose label,
 * so one secret (COOKIE_ENCRYPTION_KEY) can serve several independent cookies.
 */
export function deriveAesKey(secret: string, purpose: string): Promise<CryptoKey> {
	const cacheKey = `${purpose}\u0000${secret}`;
	let key = keyCache.get(cacheKey);
	if (!key) {
		key = (async () => {
			const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
			return crypto.subtle.deriveKey(
				{ name: "HKDF", hash: "SHA-256", salt: encoder.encode("skillshare"), info: encoder.encode(purpose) },
				material,
				{ name: "AES-GCM", length: 256 },
				false,
				["encrypt", "decrypt"],
			);
		})();
		keyCache.set(cacheKey, key);
	}
	return key;
}

/**
 * Encrypts and authenticates a JSON payload (AES-GCM). The purpose label is
 * bound as additional data, so a value sealed for one purpose cannot be
 * replayed as another.
 */
export async function sealJson(secret: string, purpose: string, payload: unknown): Promise<string> {
	const key = await deriveAesKey(secret, purpose);
	const iv = new Uint8Array(12);
	crypto.getRandomValues(iv);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: encoder.encode(purpose) },
		key,
		encoder.encode(JSON.stringify(payload)),
	);
	const out = new Uint8Array(iv.length + ciphertext.byteLength);
	out.set(iv);
	out.set(new Uint8Array(ciphertext), iv.length);
	return base64UrlEncode(out);
}

/** Inverse of `sealJson`; null when tampered, truncated or sealed for another purpose. */
export async function unsealJson<T>(secret: string, purpose: string, sealed: string): Promise<T | null> {
	try {
		const bytes = base64UrlDecode(sealed);
		if (bytes.length < 13) return null;
		const key = await deriveAesKey(secret, purpose);
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(purpose) },
			key,
			bytes.slice(12),
		);
		return JSON.parse(decoder.decode(plaintext)) as T;
	} catch {
		return null;
	}
}
