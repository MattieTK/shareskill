import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import worker from "../src/index.ts";

/**
 * Test helpers: drive the real Worker (OAuth provider + routes + McpAgent)
 * through `exports.default.fetch`, exactly as a client would.
 *
 *   const { accessToken } = await signIn("jane@example.com");          // dev-auth OAuth + PKCE
 *   const res = await apiFetch("/api/v1/me", accessToken);
 *   const mcp = await McpTestSession.connect(accessToken);              // initialize + initialized
 *   const result = await mcp.callTool("whoami");
 */

export const ORIGIN = "http://localhost";
export const CLI_REDIRECT_URI = "http://127.0.0.1/callback";

export async function workerFetch(input: string | URL, init?: RequestInit): Promise<Response> {
	const request = new Request(new URL(input, ORIGIN), { redirect: "manual", ...init });
	return exports.default.fetch(request);
}

/**
 * Calls the Worker's default handler directly with env overrides, e.g.
 * `fetchWithEnv({ AUTH_MODE: "access" }, url)`. Storage (D1, KV, DOs) is the
 * same as for `workerFetch`.
 */
export async function fetchWithEnv(overrides: Partial<Env>, input: string | URL, init?: RequestInit): Promise<Response> {
	const ctx = createExecutionContext();
	const request = new Request(new URL(input, ORIGIN), { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(request, { ...env, ...overrides } as Env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

/** Minimal cookie jar: remembers name=value from Set-Cookie, honours Max-Age=0. */
export class CookieJar {
	private readonly cookies = new Map<string, string>();

	store(response: Response): void {
		for (const header of response.headers.getSetCookie()) {
			const [pair = "", ...attributes] = header.split(";");
			const index = pair.indexOf("=");
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			const expired = attributes.some((attribute) => attribute.trim().toLowerCase() === "max-age=0");
			if (expired) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
	}

	header(): string {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	}

	has(name: string): boolean {
		return this.cookies.has(name);
	}
}

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	return btoa(String.fromCharCode(...view)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
	const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	return { verifier, challenge };
}

/** Registers a public client via DCR, the way the CLI and MCP clients do. */
export async function registerClient(redirectUris: string[] = [CLI_REDIRECT_URI], clientName = "shareskill CLI"): Promise<string> {
	const response = await workerFetch("/oauth/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: clientName,
			redirect_uris: redirectUris,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(response.status).toBe(201);
	const body = (await response.json()) as { client_id: string };
	return body.client_id;
}

export interface AuthorizeOptions {
	clientId: string;
	redirectUri: string;
	challenge: string;
	state?: string;
	resource?: string;
	origin?: string;
}

export function authorizeUrl(options: AuthorizeOptions): URL {
	const url = new URL("/authorize", options.origin ?? ORIGIN);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", options.clientId);
	url.searchParams.set("redirect_uri", options.redirectUri);
	url.searchParams.set("code_challenge", options.challenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("state", options.state ?? "test-state");
	if (options.resource) url.searchParams.set("resource", options.resource);
	return url;
}

/** Pulls the consent form's hidden `handle` out of the page. */
export function consentHandle(html: string): string {
	const match = /name="handle" value="([^"]+)"/.exec(html);
	if (!match?.[1]) throw new Error(`No consent handle in page:\n${html.slice(0, 500)}`);
	return match[1].replaceAll("&amp;", "&");
}

/**
 * Dev-auth authorization: GET /authorize (consent page), POST /authorize with
 * the email. Returns the raw POST response (302 to the client on success).
 */
export async function devAuthorize(email: string, options: AuthorizeOptions, jar = new CookieJar()): Promise<Response> {
	const url = authorizeUrl(options);
	const page = await workerFetch(url);
	expect(page.status, await page.clone().text()).toBe(200);
	jar.store(page);
	const handle = consentHandle(await page.text());
	const response = await workerFetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: url.origin },
		body: new URLSearchParams({ handle, action: "allow", email }),
	});
	jar.store(response);
	return response;
}

export interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	token_type: string;
	expires_in: number;
	scope?: string;
	resource?: string;
}

export async function exchangeCode(params: { clientId: string; code: string; redirectUri: string; verifier: string }): Promise<Response> {
	return workerFetch("/oauth/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: params.clientId,
			code: params.code,
			redirect_uri: params.redirectUri,
			code_verifier: params.verifier,
		}),
	});
}

/**
 * Full sign-in as `email` through dev auth: DCR (public client) → authorize
 * with PKCE and a loopback redirect on a random port → token exchange.
 */
export async function signIn(email: string, options: { port?: number } = {}): Promise<{ accessToken: string; refreshToken?: string; clientId: string }> {
	const clientId = await registerClient();
	const { verifier, challenge } = await pkcePair();
	const redirectUri = `http://127.0.0.1:${options.port ?? 49152 + Math.floor(Math.random() * 10000)}/callback`;
	const response = await devAuthorize(email, { clientId, redirectUri, challenge });
	expect(response.status, await response.clone().text()).toBe(302);
	const location = new URL(response.headers.get("Location")!);
	const code = location.searchParams.get("code");
	expect(code).toBeTruthy();
	const tokenResponse = await exchangeCode({ clientId, code: code!, redirectUri, verifier });
	expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);
	const tokens = (await tokenResponse.json()) as TokenResponse;
	return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, clientId };
}

export function apiFetch(path: string, token?: string, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	if (token) headers.set("Authorization", `Bearer ${token}`);
	return workerFetch(path, { ...init, headers });
}

// ---------------------------------------------------------------------------
// MCP over Streamable HTTP

export interface JsonRpcMessage {
	jsonrpc: "2.0";
	id?: string | number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
}

export const MCP_PROTOCOL_VERSION = "2025-11-25";

/** Incremental SSE reader over a fetch body. */
export class SseReader {
	private buffer = "";
	private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
	private readonly decoder = new TextDecoder();

	constructor(body: ReadableStream<Uint8Array>) {
		this.reader = body.getReader();
	}

	/** Next JSON-RPC message from a `data:` line, or null at end of stream. */
	async next(): Promise<JsonRpcMessage | null> {
		for (;;) {
			const boundary = this.buffer.indexOf("\n\n");
			if (boundary !== -1) {
				const event = this.buffer.slice(0, boundary);
				this.buffer = this.buffer.slice(boundary + 2);
				const data = event
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (data) return JSON.parse(data) as JsonRpcMessage;
				continue;
			}
			const { value, done } = await this.reader.read();
			if (done) return null;
			this.buffer += this.decoder.decode(value, { stream: true });
		}
	}

	async cancel(): Promise<void> {
		await this.reader.cancel().catch(() => {});
	}
}

/**
 * A 2025-era ("legacy") client speaking raw JSON-RPC over Streamable HTTP:
 * `initialize`, `notifications/initialized`, then requests. The server serves
 * this era statelessly (no `mcp-session-id`, no server→client requests), the
 * way today's 1.x SDK clients and Claude Code talk to it. For the 2026-07-28
 * era use `modernClient()`.
 */
export class McpTestSession {
	private nextId = 1;

	private constructor(
		readonly token: string,
		/** Always undefined: the server is stateless. Kept so callers can pass it through. */
		readonly sessionId: string | undefined,
		readonly initializeResult: Record<string, unknown>,
		readonly origin: string = ORIGIN,
	) {}

	/** `origin` (default ORIGIN) is where /mcp is reached, e.g. another local origin under dev auth. */
	static async connect(token: string, capabilities: Record<string, unknown> = {}, origin: string = ORIGIN): Promise<McpTestSession> {
		const response = await McpTestSession.post(token, undefined, {
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities, clientInfo: { name: "shareskill-tests", version: "0.0.0" } },
		}, origin);
		expect(response.status, await response.clone().text()).toBe(200);
		const sessionId = response.headers.get("mcp-session-id") ?? undefined;
		const message = await McpTestSession.readResponse(response, 0);
		const session = new McpTestSession(token, sessionId, message.result!, origin);
		const initialized = await McpTestSession.post(token, sessionId, { jsonrpc: "2.0", method: "notifications/initialized" }, origin);
		expect(initialized.status).toBe(202);
		return session;
	}

	static post(token: string | undefined, sessionId: string | undefined, message: JsonRpcMessage, origin: string = ORIGIN): Promise<Response> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
		};
		if (token) headers.Authorization = `Bearer ${token}`;
		if (sessionId) headers["mcp-session-id"] = sessionId;
		return workerFetch(new URL("/mcp", origin), { method: "POST", headers, body: JSON.stringify(message) });
	}

	/** Reads an SSE (or JSON) response until the message with `id` arrives. */
	static async readResponse(response: Response, id: string | number): Promise<JsonRpcMessage> {
		if (response.headers.get("Content-Type")?.includes("application/json")) {
			return (await response.json()) as JsonRpcMessage;
		}
		const reader = new SseReader(response.body!);
		for (;;) {
			const message = await reader.next();
			if (!message) throw new Error(`Stream ended before response ${id}`);
			if (message.id === id && !message.method) {
				await reader.cancel();
				return message;
			}
		}
	}

	/** Sends a request and returns the raw HTTP response (for streaming tests). */
	send(method: string, params: Record<string, unknown> = {}): { id: number; response: Promise<Response> } {
		const id = this.nextId++;
		return { id, response: McpTestSession.post(this.token, this.sessionId, { jsonrpc: "2.0", id, method, params }, this.origin) };
	}

	async request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcMessage> {
		const { id, response } = this.send(method, params);
		return McpTestSession.readResponse(await response, id);
	}

	async callTool(name: string, args: Record<string, unknown> = {}): Promise<JsonRpcMessage> {
		return this.request("tools/call", { name, arguments: args });
	}

	/** Answers a server→client request (e.g. elicitation/create) on this session. */
	async respond(id: string | number, result: Record<string, unknown>): Promise<Response> {
		return McpTestSession.post(this.token, this.sessionId, { jsonrpc: "2.0", id, result }, this.origin);
	}
}

// ---------------------------------------------------------------------------
// MCP with the v2 SDK client (2026-07-28 era, or legacy for comparison)

export type ElicitAnswer = { action: "accept"; content?: Record<string, string | number | boolean | string[]> } | { action: "decline" } | { action: "cancel" };

export interface V2ClientOptions {
	/** "modern" (default) pins 2026-07-28 via server/discover; "legacy" is the plain 2025 initialize handshake. */
	era?: "modern" | "legacy";
	/** Declares form elicitation and answers every elicitation with this. Omit for a client without elicitation. */
	answer?: (params: { message: string }) => ElicitAnswer;
	/** false: manual multi-round-trip mode (calls pass `allowInputRequired`). Default true. */
	autoFulfill?: boolean;
	origin?: string;
}

export interface V2Client {
	client: Client;
	/** Messages of the elicitations the client was asked, in order. */
	elicitations: string[];
	close(): Promise<void>;
}

/** Connects the v2 MCP SDK client to the Worker (through `exports.default.fetch`) with a bearer token. */
export async function v2Client(token: string, options: V2ClientOptions = {}): Promise<V2Client> {
	const elicitations: string[] = [];
	const client = new Client(
		{ name: "shareskill-tests-v2", version: "0.0.0" },
		{
			capabilities: options.answer ? { elicitation: { form: {} } } : {},
			versionNegotiation: { mode: options.era === "legacy" ? "legacy" : { pin: "2026-07-28" } },
			inputRequired: { autoFulfill: options.autoFulfill ?? true },
		},
	);
	if (options.answer) {
		const answer = options.answer;
		client.setRequestHandler("elicitation/create", async (request) => {
			const message = String((request.params as { message?: unknown }).message ?? "");
			elicitations.push(message);
			return answer({ message });
		});
	}
	const transport = new StreamableHTTPClientTransport(new URL("/mcp", options.origin ?? ORIGIN), {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
		fetch: (input, init) => exports.default.fetch(new Request(input, init)),
	});
	await client.connect(transport);
	return { client, elicitations, close: () => client.close() };
}
