/**
 * Typed accessors for the Worker's vars (docs/SPEC.md §11). Parse env here,
 * not ad hoc in feature code.
 */

/** Lowercased, trimmed email: the identity key everywhere (users, grants, invites). */
export function normalizeEmail(raw: string): string {
	return raw.trim().toLowerCase();
}

/** A deliberately loose shape check; the real check is that Access vouched for it. */
export function isEmailShaped(email: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function emailDomain(email: string): string {
	const at = email.lastIndexOf("@");
	return at === -1 ? "" : email.slice(at + 1);
}

function splitList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
}

/** COMPANY_DOMAINS as a list of lowercased domains. */
export function companyDomains(env: Env): string[] {
	return splitList(env.COMPANY_DOMAINS).map((domain) => domain.replace(/^@/, ""));
}

/**
 * True when the (normalized) email's domain is exactly one of COMPANY_DOMAINS.
 * Subdomains are not implied: list them explicitly.
 */
export function isCompanyEmail(env: Env, email: string): boolean {
	const normalized = normalizeEmail(email);
	if (!isEmailShaped(normalized)) return false;
	return companyDomains(env).includes(emailDomain(normalized));
}

/** ADMIN_EMAILS as a set of normalized emails. */
export function adminEmails(env: Env): Set<string> {
	return new Set(splitList(env.ADMIN_EMAILS));
}

export function isAdminEmail(env: Env, email: string): boolean {
	return adminEmails(env).has(normalizeEmail(email));
}

/** PUBLIC_URL's origin (no trailing slash). */
export function publicOrigin(env: Env): string {
	return new URL(env.PUBLIC_URL).origin;
}

export type AuthMode = "access" | "dev";

export function authMode(env: Env): AuthMode {
	const mode = String(env.AUTH_MODE ?? "access");
	if (mode !== "access" && mode !== "dev") {
		throw new Error(`AUTH_MODE must be "access" or "dev", got ${JSON.stringify(mode)}`);
	}
	return mode;
}
