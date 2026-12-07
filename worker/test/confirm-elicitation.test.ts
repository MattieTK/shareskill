import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { McpTestSession, v2Client, type ElicitAnswer, type V2Client } from "./helpers.ts";
import { captureEmails, confirmInBrowser, createSkill, createUser, signInUser, uniqueEmail } from "./helpers-sharing.ts";

/**
 * Confirmation-gated tools over MCP (docs/SPEC.md §9.1, §13.1):
 * - 2026-07-28 clients that declare form elicitation are asked in-band (the
 *   multi-round-trip flow; the v2 SDK client fulfils it automatically).
 * - Everything else (legacy-era clients, clients without elicitation) gets the
 *   `/confirm/<token>` URL flow. No path skips the confirmation.
 */

/** A 2026-07-28 client that answers every elicitation with `answer` and records the prompts. */
async function elicitingClient(token: string, answer: ElicitAnswer["action"]): Promise<V2Client> {
	return v2Client(token, { answer: () => (answer === "accept" ? { action: "accept", content: {} } : { action: answer }) });
}

async function callTool(mcp: V2Client, name: string, args: Record<string, unknown>): Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean; text: string }> {
	const result = await mcp.client.callTool({ name, arguments: args });
	const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("\n");
	return { structuredContent: result.structuredContent as Record<string, unknown> | undefined, isError: result.isError as boolean | undefined, text };
}

async function skillRow(uuid: string): Promise<{ deleted_at: string | null; visibility: string }> {
	return (await env.DB.prepare("SELECT deleted_at, visibility FROM skills WHERE id = ?").bind(uuid).first<{ deleted_at: string | null; visibility: string }>())!;
}

async function pendingConfirmations(userId: string): Promise<number> {
	return (await env.DB.prepare("SELECT COUNT(*) AS n FROM confirmations WHERE user_id = ?").bind(userId).first<{ n: number }>())!.n;
}

describe("MCP confirmations", () => {
	it("lists the sharing tools", async () => {
		const { token } = await signInUser(uniqueEmail("el-list"));
		const session = await McpTestSession.connect(token);
		const list = await session.request("tools/list");
		const names = (list.result!.tools as { name: string }[]).map((tool) => tool.name);
		expect(names).toEqual(expect.arrayContaining(["share_skill", "unshare_skill", "transfer_skill", "respond_to_transfer", "list_transfers", "delete_skill"]));
	});

	it("delete_skill: elicitation accept deletes", async () => {
		const { token, user } = await signInUser(uniqueEmail("el-accept"));
		const skill = await createSkill(user, "elicit-delete");
		const mcp = await elicitingClient(token, "accept");
		const result = await callTool(mcp, "delete_skill", { id: skill.id });
		expect(mcp.elicitations).toHaveLength(1);
		expect(mcp.elicitations[0]).toContain("not removed");
		expect(result.structuredContent).toMatchObject({ deleted: true, id: skill.id, message: expect.stringContaining("not removed") });
		expect((await skillRow(skill.uuid)).deleted_at).not.toBeNull();
		expect(await pendingConfirmations(user.id)).toBe(0);
		const actions = (await env.DB.prepare("SELECT action, detail_json FROM audit_log WHERE actor_id = ? AND action LIKE 'confirmation.%'").bind(user.id).all<{ action: string; detail_json: string }>()).results;
		expect(actions).toEqual([{ action: "confirmation.confirmed", detail_json: expect.stringContaining('"via":"elicitation"') }]);
	});

	for (const answer of ["decline", "cancel"] as const) {
		it(`delete_skill: elicitation ${answer} changes nothing`, async () => {
			const { token, user } = await signInUser(uniqueEmail(`el-${answer}`));
			const skill = await createSkill(user, `elicit-keep-${answer}`);
			const mcp = await elicitingClient(token, answer);
			const result = await callTool(mcp, "delete_skill", { id: skill.id });
			expect(mcp.elicitations).toHaveLength(1);
			expect(result.structuredContent).toMatchObject({ cancelled: true });
			expect(result.isError).toBeFalsy();
			expect((await skillRow(skill.uuid)).deleted_at).toBeNull();
			expect(await pendingConfirmations(user.id)).toBe(0);
		});
	}

	it("share_skill company: elicitation decline / accept", async () => {
		const { token, user } = await signInUser(uniqueEmail("el-share"));
		const skill = await createSkill(user, "elicit-share");

		const declining = await elicitingClient(token, "decline");
		const declined = await callTool(declining, "share_skill", { id: skill.id, visibility: "company" });
		expect(declined.structuredContent).toMatchObject({ cancelled: true });
		expect((await skillRow(skill.uuid)).visibility).toBe("private");

		const accepting = await elicitingClient(token, "accept");
		const accepted = await callTool(accepting, "share_skill", { id: skill.id, visibility: "company" });
		expect(accepting.elicitations).toHaveLength(1);
		expect(accepting.elicitations[0]).toContain("everyone at the company");
		expect(accepted.structuredContent).toMatchObject({ visibility: "company" });
		expect((await skillRow(skill.uuid)).visibility).toBe("company");
	});

	it("share_skill without a visibility change asks nothing", async () => {
		const { token, user } = await signInUser(uniqueEmail("el-noask"));
		const skill = await createSkill(user, "elicit-noask");
		const mcp = await elicitingClient(token, "accept");
		const emails = captureEmails();
		try {
			await createUser("noask-friend@example.com");
			const result = await callTool(mcp, "share_skill", { id: skill.id, emails: ["noask-friend@example.com"] });
			expect(result.structuredContent).toMatchObject({ visibility: "people", added: ["noask-friend@example.com"] });
			expect(mcp.elicitations).toEqual([]);
		} finally {
			emails.restore();
		}
	});

	it("transfer_skill: the sender is asked in-band; decline cancels the transfer, accept sends it", async () => {
		const { token, user } = await signInUser(uniqueEmail("el-transfer"));
		const bob = await createUser(uniqueEmail("el-transfer-bob"));
		const skill = await createSkill(user, "elicit-transfer");
		const emails = captureEmails();
		try {
			const declined = await callTool(await elicitingClient(token, "decline"), "transfer_skill", { id: skill.id, to_email: bob.email });
			expect(declined.structuredContent).toMatchObject({ cancelled: true });
			const accepting = await elicitingClient(token, "accept");
			const sent = await callTool(accepting, "transfer_skill", { id: skill.id, to_email: bob.email });
			expect(accepting.elicitations[0]).toContain(`Transfer ownership of ${skill.id} to ${bob.email}`);
			expect(sent.structuredContent).toMatchObject({ transfer: { status: "awaiting_recipient", to_email: bob.email } });
		} finally {
			emails.restore();
		}
		const statuses = (await env.DB.prepare("SELECT status FROM transfers WHERE skill_id = ? ORDER BY created_at").bind(skill.uuid).all<{ status: string }>()).results;
		expect(statuses.map((row) => row.status)).toEqual(["cancelled", "awaiting_recipient"]);
	});

	describe("never skipped without elicitation", () => {
		for (const [label, connect] of [
			["legacy client", (token: string) => McpTestSession.connect(token)],
			["legacy client declaring elicitation", (token: string) => McpTestSession.connect(token, { elicitation: { form: {} } })],
		] as const) {
			it(`${label}: delete_skill returns the confirmation URL and accepts the confirmation_id afterwards`, async () => {
				const { token, user } = await signInUser(uniqueEmail("el-url"));
				const skill = await createSkill(user, "url-delete");
				const session = await connect(token);
				const first = await session.callTool("delete_skill", { id: skill.id });
				const structured = first.result!.structuredContent as { confirmation_required: { confirmation_id: string; url: string }; next_step: string };
				const text = (first.result!.content as { text: string }[])[0]!.text;
				expect(text).toContain(structured.confirmation_required.url);
				expect(text).toContain(`confirmation_id: "${structured.confirmation_required.confirmation_id}"`);
				expect((await skillRow(skill.uuid)).deleted_at).toBeNull();

				const early = await session.callTool("delete_skill", { id: skill.id, confirmation_id: structured.confirmation_required.confirmation_id });
				expect(early.result?.isError).toBe(true);
				expect((await skillRow(skill.uuid)).deleted_at).toBeNull();

				await confirmInBrowser(structured.confirmation_required.url, user);
				const second = await session.callTool("delete_skill", { id: skill.id, confirmation_id: structured.confirmation_required.confirmation_id });
				expect(second.result).toMatchObject({ structuredContent: { deleted: true } });

				const third = await session.callTool("delete_skill", { id: skill.id, confirmation_id: structured.confirmation_required.confirmation_id });
				expect(third.result?.isError).toBe(true);
			});
		}

		it("2026-07-28 client without elicitation: share_skill company, delete_skill and transfer_skill all need the URL", async () => {
			const { token, user } = await signInUser(uniqueEmail("el-modern-url"));
			const bob = await createUser(uniqueEmail("el-modern-url-bob"));
			const skill = await createSkill(user, "modern-url");
			const mcp = await v2Client(token);
			const emails = captureEmails();
			try {
				for (const [name, args] of [
					["share_skill", { id: skill.id, visibility: "company" }],
					["delete_skill", { id: skill.id }],
					["transfer_skill", { id: skill.id, to_email: bob.email }],
				] as const) {
					const result = await callTool(mcp, name, args);
					expect(result.structuredContent, name).toMatchObject({ confirmation_required: { url: expect.stringContaining("/confirm/") } });
				}
			} finally {
				emails.restore();
			}
			const row = await skillRow(skill.uuid);
			expect(row).toEqual({ deleted_at: null, visibility: "private" });
			const sent = await env.DB.prepare("SELECT COUNT(*) AS n FROM transfers WHERE skill_id = ? AND status = 'awaiting_recipient'").bind(skill.uuid).first<{ n: number }>();
			expect(sent!.n).toBe(0);
		});
	});
});
