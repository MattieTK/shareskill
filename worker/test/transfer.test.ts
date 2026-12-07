import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type { User } from "../src/context.ts";
import { run } from "../src/db.ts";
import { loadOwnedSkill, loadVisibleSkill } from "../src/services/skill-access.ts";
import {
	cancelTransfer,
	listTransfers,
	respondToTransfer,
	transferSkill,
	type TransferSkillResult,
} from "../src/services/transfers.ts";
import { apiFetch } from "./helpers.ts";
import {
	auditActions,
	captureEmails,
	confirmInBrowser,
	createSkill,
	createUser,
	ctxFor,
	decideById,
	jsonBody,
	signInUser,
	uniqueEmail,
	type TestSkill,
} from "./helpers-sharing.ts";

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
});

function capture() {
	const captured = captureEmails();
	restore = captured.restore;
	return captured.sent;
}

/** transfer_skill through the URL flow (confirmed directly), returning the open transfer. */
async function offer(owner: User, skill: TestSkill, to: string): Promise<TransferSkillResult> {
	const ctx = ctxFor(owner);
	const first = await transferSkill(ctx, { id: skill.id, to_email: to });
	expect(first).toHaveProperty("confirmation_required");
	const id = (first as { confirmation_required: { confirmation_id: string } }).confirmation_required.confirmation_id;
	await decideById(owner, id);
	const result = await transferSkill(ctx, { id: skill.id, to_email: to, confirmation_id: id });
	expect(result).toHaveProperty("transfer");
	return result as TransferSkillResult;
}

async function ownerOf(uuid: string): Promise<{ owner_id: string; namespace_handle: string; name: string }> {
	return (await env.DB.prepare("SELECT owner_id, namespace_handle, name FROM skills WHERE id = ?").bind(uuid).first())!;
}

describe("transfers", () => {
	it("accept: ownership moves, namespace and id stay", async () => {
		const sent = capture();
		const alice = await createUser(uniqueEmail("tr-alice"), "Alice");
		const bob = await createUser(uniqueEmail("tr-bob"));
		const skill = await createSkill(alice, "moving");

		const pending = await transferSkill(ctxFor(alice), { id: skill.id, to_email: bob.email });
		expect(pending).toMatchObject({ confirmation_required: { message: expect.stringContaining(bob.email) } });
		// Not visible to the recipient until the sender confirmed.
		expect((await listTransfers(ctxFor(bob))).transfers).toEqual([]);
		expect(sent).toHaveLength(0);

		const id = (pending as { confirmation_required: { confirmation_id: string } }).confirmation_required.confirmation_id;
		await decideById(alice, id);
		const offered = (await transferSkill(ctxFor(alice), { id: skill.id, to_email: bob.email, confirmation_id: id })) as TransferSkillResult;
		expect(offered.transfer).toMatchObject({ status: "awaiting_recipient", skill_id: skill.id, to_email: bob.email, direction: "outgoing" });
		expect(offered.notification_status).toBe("sent");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ to: bob.email, subject: expect.stringContaining(skill.id) });
		expect(sent[0]!.text).not.toContain("Test skill");

		const incoming = (await listTransfers(ctxFor(bob))).transfers;
		expect(incoming).toEqual([expect.objectContaining({ id: offered.transfer.id, direction: "incoming", from: expect.objectContaining({ email: alice.email }) })]);

		// Alice still owns it until Bob accepts.
		expect((await ownerOf(skill.uuid)).owner_id).toBe(alice.id);
		const accepted = await respondToTransfer(ctxFor(bob), { transfer_id: offered.transfer.id, accept: true });
		expect(accepted.transfer.status).toBe("accepted");
		expect(await ownerOf(skill.uuid)).toEqual({ owner_id: bob.id, namespace_handle: alice.handle, name: "moving" });
		await expect(loadOwnedSkill(ctxFor(bob), skill.id)).resolves.toMatchObject({ id: skill.uuid });
		// Private skill: the old owner loses access.
		await expect(loadVisibleSkill(ctxFor(alice), skill.id)).rejects.toMatchObject({ code: "not_found" });

		// Done is done.
		await expect(respondToTransfer(ctxFor(bob), { transfer_id: offered.transfer.id, accept: true })).rejects.toMatchObject({ code: "conflict" });
		expect(await auditActions(skill.uuid)).toEqual(["transfer.requested", "transfer.confirmed", "transfer.notified", "transfer.accepted"]);
	});

	it("decline: nothing changes", async () => {
		capture();
		const alice = await createUser(uniqueEmail("tr-dec-a"));
		const bob = await createUser(uniqueEmail("tr-dec-b"));
		const skill = await createSkill(alice, "staying");
		const { transfer } = await offer(alice, skill, bob.email);
		const declined = await respondToTransfer(ctxFor(bob), { transfer_id: transfer.id, accept: false });
		expect(declined.transfer.status).toBe("declined");
		expect((await ownerOf(skill.uuid)).owner_id).toBe(alice.id);
		expect(await auditActions(skill.uuid)).toContain("transfer.declined");
	});

	it("only the recipient can respond; the sender can cancel", async () => {
		capture();
		const alice = await createUser(uniqueEmail("tr-can-a"));
		const bob = await createUser(uniqueEmail("tr-can-b"));
		const eve = await createUser(uniqueEmail("tr-can-e"));
		const skill = await createSkill(alice, "cancel-me");
		const { transfer } = await offer(alice, skill, bob.email);

		await expect(respondToTransfer(ctxFor(eve), { transfer_id: transfer.id, accept: true })).rejects.toMatchObject({ code: "not_found" });
		await expect(respondToTransfer(ctxFor(alice), { transfer_id: transfer.id, accept: true })).rejects.toMatchObject({ code: "forbidden" });
		await expect(cancelTransfer(ctxFor(bob), { transfer_id: transfer.id })).rejects.toMatchObject({ code: "forbidden" });

		const cancelled = await respondToTransfer(ctxFor(alice), { transfer_id: transfer.id, accept: false });
		expect(cancelled.transfer.status).toBe("cancelled");
		await expect(respondToTransfer(ctxFor(bob), { transfer_id: transfer.id, accept: true })).rejects.toMatchObject({ code: "conflict" });
		expect((await ownerOf(skill.uuid)).owner_id).toBe(alice.id);
		expect(await auditActions(skill.uuid)).toContain("transfer.cancelled");

		// After cancelling, a new transfer can be offered.
		const again = await offer(alice, skill, bob.email);
		expect(again.transfer.id).not.toBe(transfer.id);
	});

	it("expires after 7 days", async () => {
		capture();
		const alice = await createUser(uniqueEmail("tr-exp-a"));
		const bob = await createUser(uniqueEmail("tr-exp-b"));
		const skill = await createSkill(alice, "expires");
		const { transfer } = await offer(alice, skill, bob.email);
		expect(Date.parse(transfer.expires_at) - Date.parse(transfer.updated_at)).toBe(7 * 24 * 3600_000);

		await run(env.DB, "UPDATE transfers SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), transfer.id);
		await expect(respondToTransfer(ctxFor(bob), { transfer_id: transfer.id, accept: true })).rejects.toMatchObject({ code: "gone" });
		expect((await ownerOf(skill.uuid)).owner_id).toBe(alice.id);
		const listed = (await listTransfers(ctxFor(alice))).transfers.find((t) => t.id === transfer.id);
		expect(listed?.status).toBe("expired");
		expect(await auditActions(skill.uuid)).toContain("transfer.expired");
	});

	it("refuses a second open transfer, self-transfer and non-company recipients", async () => {
		capture();
		const alice = await createUser(uniqueEmail("tr-two-a"));
		const bob = await createUser(uniqueEmail("tr-two-b"));
		const carol = await createUser(uniqueEmail("tr-two-c"));
		const skill = await createSkill(alice, "one-at-a-time");
		const ctx = ctxFor(alice);

		await expect(transferSkill(ctx, { id: skill.id, to_email: alice.email.toUpperCase() })).rejects.toMatchObject({ code: "invalid_request" });
		await expect(transferSkill(ctx, { id: skill.id, to_email: "bob@elsewhere.net" })).rejects.toMatchObject({
			code: "invalid_request",
			message: expect.stringContaining("bob@elsewhere.net"),
		});

		await offer(alice, skill, bob.email);
		await expect(transferSkill(ctx, { id: skill.id, to_email: carol.email })).rejects.toMatchObject({ code: "conflict" });
	});

	it("a sender declining the confirmation cancels the pending transfer", async () => {
		const alice = await createUser(uniqueEmail("tr-decl-a"));
		const bob = await createUser(uniqueEmail("tr-decl-b"));
		const skill = await createSkill(alice, "never-mind");
		const result = await transferSkill(ctxFor(alice), { id: skill.id, to_email: bob.email, elicit: async () => "decline" });
		expect(result).toMatchObject({ cancelled: true });
		const row = await env.DB.prepare("SELECT status FROM transfers WHERE skill_id = ?").bind(skill.uuid).first<{ status: string }>();
		expect(row!.status).toBe("cancelled");
	});

	it("accept fails cleanly when the skill was deleted meanwhile", async () => {
		capture();
		const alice = await createUser(uniqueEmail("tr-stale-a"));
		const bob = await createUser(uniqueEmail("tr-stale-b"));
		const skill = await createSkill(alice, "stale");
		const { transfer } = await offer(alice, skill, bob.email);
		// Simulate a concurrent delete that hasn't touched the transfer row.
		await run(env.DB, "UPDATE skills SET deleted_at = ? WHERE id = ?", new Date().toISOString(), skill.uuid);
		await expect(respondToTransfer(ctxFor(bob), { transfer_id: transfer.id, accept: true })).rejects.toMatchObject({ code: "conflict" });
		expect((await ownerOf(skill.uuid)).owner_id).toBe(alice.id);
	});

	it("works over REST, including the browser confirmation and cancel route", async () => {
		const sent = capture();
		const { token: aliceToken, user: alice } = await signInUser(uniqueEmail("tr-rest-a"));
		const { token: bobToken, user: bob } = await signInUser(uniqueEmail("tr-rest-b"));
		const skill = await createSkill(alice, "rest-transfer");
		const path = `/api/v1/skills/${skill.id.slice(1)}/transfer`;

		const first = await apiFetch(path, aliceToken, jsonBody({ body: { to_email: bob.email } }));
		expect(first.status).toBe(202);
		const { confirmation_required: required } = (await first.json()) as { confirmation_required: { confirmation_id: string; url: string } };
		await confirmInBrowser(required.url, alice);
		const second = await apiFetch(path, aliceToken, jsonBody({ body: { to_email: bob.email, confirmation_id: required.confirmation_id } }));
		expect(second.status).toBe(200);
		const { transfer } = (await second.json()) as { transfer: { id: string } };
		expect(sent).toHaveLength(1);

		const list = (await (await apiFetch("/api/v1/transfers", bobToken)).json()) as { transfers: { id: string; direction: string }[] };
		expect(list.transfers).toEqual([expect.objectContaining({ id: transfer.id, direction: "incoming" })]);

		const cancel = await apiFetch(`/api/v1/transfers/${transfer.id}/cancel`, aliceToken, jsonBody({ body: {} }));
		expect(cancel.status).toBe(200);
		expect(await cancel.json()).toMatchObject({ transfer: { status: "cancelled" } });

		// New offer, then Bob accepts over REST.
		const third = await apiFetch(path, aliceToken, jsonBody({ body: { to_email: bob.email } }));
		const { confirmation_required: required2 } = (await third.json()) as { confirmation_required: { confirmation_id: string; url: string } };
		await confirmInBrowser(required2.url, alice);
		const fourth = await apiFetch(path, aliceToken, jsonBody({ body: { to_email: bob.email, confirmation_id: required2.confirmation_id } }));
		const { transfer: transfer2 } = (await fourth.json()) as { transfer: { id: string } };
		const accept = await apiFetch(`/api/v1/transfers/${transfer2.id}`, bobToken, jsonBody({ body: { accept: true } }));
		expect(accept.status).toBe(200);
		expect(await accept.json()).toMatchObject({ transfer: { status: "accepted", skill_id: skill.id } });
		expect((await ownerOf(skill.uuid)).owner_id).toBe(bob.id);
	});
});
