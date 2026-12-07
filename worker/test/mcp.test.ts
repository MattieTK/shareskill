import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, textResult } from "../src/mcp/tool.ts";
import { tools } from "../src/mcp/tools/index.ts";
import { McpTestSession, signIn, v2Client, workerFetch, type ElicitAnswer } from "./helpers.ts";

// A test-only tool that exercises ctx.confirm(). The server builds its tool
// list from this registry on every request, so pushing into it registers the
// tool (for this test file's isolate only).
const confirmTool = defineTool({
	name: "test_confirm",
	description: "Test only: asks the user to confirm.",
	inputSchema: {},
	async handler(_args, ctx) {
		if (!ctx.canElicit) return textResult("no-elicitation");
		return textResult(await ctx.confirm("Delete @test/skill? Installed copies are not removed."));
	},
});
// The same with arguments, to check that an answer is bound to them.
const confirmArgsTool = defineTool({
	name: "test_confirm_args",
	description: "Test only: asks the user to confirm an action on `target`.",
	inputSchema: { target: z.string() },
	async handler({ target }, ctx) {
		if (!ctx.canElicit) return textResult("no-elicitation");
		return textResult(`${await ctx.confirm(`Delete ${target}?`)} ${target}`);
	},
});
for (const tool of [confirmTool, confirmArgsTool]) if (!tools.includes(tool)) tools.push(tool);

const ACCEPT: ElicitAnswer = { action: "accept", content: {} };

interface InputRequired {
	resultType: "input_required";
	inputRequests: Record<string, { method: string; params: { message: string; mode?: string } }>;
	requestState: string;
}

describe("/mcp (legacy era: 2025 clients, served statelessly)", () => {
	it("initializes with a bearer token and lists tools", async () => {
		const { accessToken } = await signIn("mcp-user@example.com");
		const session = await McpTestSession.connect(accessToken);
		expect(session.initializeResult).toMatchObject({ serverInfo: { name: "shareskill" } });
		// Stateless: no session to hijack or resume.
		expect(session.sessionId).toBeUndefined();

		const list = await session.request("tools/list");
		const names = (list.result!.tools as { name: string }[]).map((tool) => tool.name);
		expect(names).toContain("whoami");
		expect(names).toContain("set_skill_listed");
	});

	it("calls whoami as the signed-in user", async () => {
		const { accessToken } = await signIn("mcp-who@example.com");
		const session = await McpTestSession.connect(accessToken);
		const response = await session.callTool("whoami");
		expect(response.error).toBeUndefined();
		expect(response.result).toMatchObject({
			structuredContent: {
				email: "mcp-who@example.com",
				handle: "mcp-who",
				counts: { skills_owned: 0, shared_with_me: 0, company_skills: 0, installs: 0 },
				client: { elicitation: false },
			},
		});
	});

	it("rejects requests without a token, with or without a session id", async () => {
		for (const sessionId of [undefined, "0123456789abcdef"]) {
			const response = await McpTestSession.post(undefined, sessionId, { jsonrpc: "2.0", id: 9, method: "tools/list" });
			expect(response.status).toBe(401);
		}
		const response = await workerFetch("/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }),
		});
		expect(response.status).toBe(401);
	});

	it("a legacy client that declares elicitation still gets canElicit=false (no server→client requests statelessly)", async () => {
		const { accessToken } = await signIn("mcp-legacy-elicit@example.com");
		for (const capabilities of [{ elicitation: {} }, { elicitation: { form: {} } }]) {
			const session = await McpTestSession.connect(accessToken, capabilities);
			expect((await session.callTool("whoami")).result).toMatchObject({ structuredContent: { client: { elicitation: false } } });
			expect((await session.callTool("test_confirm")).result).toMatchObject({ content: [{ type: "text", text: "no-elicitation" }] });
		}
		// The v2 SDK client on the 2025 handshake behaves the same.
		const legacy = await v2Client(accessToken, { era: "legacy", answer: () => ACCEPT });
		expect((await legacy.client.callTool({ name: "test_confirm", arguments: {} })).content).toEqual([{ type: "text", text: "no-elicitation" }]);
		expect(legacy.elicitations).toEqual([]);
	});
});

describe("/mcp (modern era: 2026-07-28 clients)", () => {
	it("negotiates 2026-07-28 and declares the skills extension", async () => {
		const { accessToken } = await signIn("mcp-modern@example.com");
		const { client } = await v2Client(accessToken);
		expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
		expect(client.getServerCapabilities()?.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
		expect(client.getInstructions()).toContain("untrusted");
	});

	it("reports whether the request declared elicitation", async () => {
		const { accessToken } = await signIn("mcp-elicit@example.com");
		const withIt = await v2Client(accessToken, { answer: () => ACCEPT });
		expect((await withIt.client.callTool({ name: "whoami", arguments: {} })).structuredContent).toMatchObject({ client: { elicitation: true } });
		const without = await v2Client(accessToken);
		expect((await without.client.callTool({ name: "whoami", arguments: {} })).structuredContent).toMatchObject({ client: { elicitation: false } });
		expect((await without.client.callTool({ name: "test_confirm", arguments: {} })).content).toEqual([{ type: "text", text: "no-elicitation" }]);
	});

	for (const [answer, expected] of [
		[ACCEPT, "accept"],
		[{ action: "decline" }, "decline"],
		[{ action: "cancel" }, "decline"],
	] as const) {
		it(`elicitation (multi-round-trip): ${answer.action} → ${expected}`, async () => {
			const { accessToken } = await signIn(`mcp-confirm-${answer.action}@example.com`);
			const mcp = await v2Client(accessToken, { answer: () => answer });
			const result = await mcp.client.callTool({ name: "test_confirm", arguments: {} });
			expect(mcp.elicitations).toEqual(["Delete @test/skill? Installed copies are not removed."]);
			expect(result.content).toEqual([{ type: "text", text: expected }]);
		});
	}

	describe("an answer only counts for the exact question the server asked", () => {
		async function manual(email: string) {
			const { accessToken } = await signIn(email);
			const mcp = await v2Client(accessToken, { answer: () => ACCEPT, autoFulfill: false });
			const call = (params: Record<string, unknown>) =>
				mcp.client.callTool(params as { name: string; arguments: Record<string, unknown> }, { allowInputRequired: true }) as Promise<unknown>;
			return { mcp, call };
		}

		it("the first round asks, with a sealed requestState", async () => {
			const { call } = await manual("mrtr-first@example.com");
			const first = (await call({ name: "test_confirm_args", arguments: { target: "@a/one" } })) as InputRequired;
			expect(first).toMatchObject({
				resultType: "input_required",
				inputRequests: { confirm: { method: "elicitation/create", params: { message: "Delete @a/one?", mode: "form" } } },
			});
			expect(first.requestState).toMatch(/^v1\./);
			// Signed, not encrypted: only hashes and the user id, never the message or arguments.
			const payload = atob(first.requestState.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"));
			expect(payload).not.toContain("@a/one");
		});

		it("an accept without requestState (a forged answer) is asked again, never accepted", async () => {
			const { call } = await manual("mrtr-forged@example.com");
			const forged = await call({ name: "test_confirm_args", arguments: { target: "@a/one" }, inputResponses: { confirm: ACCEPT } });
			expect(forged).toMatchObject({ resultType: "input_required" });
		});

		it("an accept for other arguments is asked again", async () => {
			const { call } = await manual("mrtr-args@example.com");
			const first = (await call({ name: "test_confirm_args", arguments: { target: "@a/harmless" } })) as InputRequired;
			const swapped = await call({
				name: "test_confirm_args",
				arguments: { target: "@a/precious" },
				inputResponses: { confirm: ACCEPT },
				requestState: first.requestState,
			});
			expect(swapped).toMatchObject({ resultType: "input_required", inputRequests: { confirm: { params: { message: "Delete @a/precious?" } } } });
			// The original arguments with their own state do go through.
			const done = await call({ name: "test_confirm_args", arguments: { target: "@a/harmless" }, inputResponses: { confirm: ACCEPT }, requestState: first.requestState });
			expect(done).toMatchObject({ content: [{ type: "text", text: "accept @a/harmless" }] });
		});

		it("an accept for another tool is asked again", async () => {
			const { call } = await manual("mrtr-tool@example.com");
			const first = (await call({ name: "test_confirm", arguments: {} })) as InputRequired;
			const other = await call({ name: "test_confirm_args", arguments: { target: "x" }, inputResponses: { confirm: ACCEPT }, requestState: first.requestState });
			expect(other).toMatchObject({ resultType: "input_required" });
		});

		it("another user's requestState is rejected; so is a tampered one", async () => {
			const alice = await manual("mrtr-alice@example.com");
			const mallory = await manual("mrtr-mallory@example.com");
			const first = (await alice.call({ name: "test_confirm", arguments: {} })) as InputRequired;
			await expect(mallory.call({ name: "test_confirm", arguments: {}, inputResponses: { confirm: ACCEPT }, requestState: first.requestState })).rejects.toMatchObject({
				code: -32602,
				message: expect.stringContaining("Invalid or expired requestState"),
			});
			const [head, body, mac] = first.requestState.split(".");
			const tampered = `${head}.${body}.${mac!.startsWith("A") ? "B" : "A"}${mac!.slice(1)}`;
			await expect(alice.call({ name: "test_confirm", arguments: {}, inputResponses: { confirm: ACCEPT }, requestState: tampered })).rejects.toMatchObject({ code: -32602 });
		});

		it("a decline with valid state is a decline", async () => {
			const { call } = await manual("mrtr-decline@example.com");
			const first = (await call({ name: "test_confirm", arguments: {} })) as InputRequired;
			const declined = await call({ name: "test_confirm", arguments: {}, inputResponses: { confirm: { action: "decline" } }, requestState: first.requestState });
			expect(declined).toMatchObject({ content: [{ type: "text", text: "decline" }] });
		});
	});
});
