/**
 * REST contract test: drives every /api/v1 endpoint the CLI calls through the
 * real Worker and parses each response with the @skillshare/core/api schema the
 * CLI uses (the CLI fails with `bad_response` on any mismatch). It also checks
 * the HTTP status codes the CLI relies on (201 publish/upload, 202
 * confirmation_required, 200 cancelled).
 */
import {
	CancelTransferResponseSchema,
	CheckUpdatesResponseSchema,
	ConfirmationStatusResponseSchema,
	CreateUploadResponseSchema,
	DeleteSkillResponseSchema,
	DownloadResponseSchema,
	FinalizeUploadResponseSchema,
	GetSkillResponseSchema,
	ListTransfersResponseSchema,
	MeResponseSchema,
	RecordInstallResponseSchema,
	RespondTransferResponseSchema,
	SearchSkillsResponseSchema,
	ShareResponseSchema,
	SkillStatsListResponseSchema,
	SkillStatsResponseSchema,
	TransferResponseSchema,
	UnshareResponseSchema,
	isCancelled,
	isConfirmationRequired,
	isPublishFindings,
	type ConfirmationRequired,
} from "@skillshare/core/api";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { apiFetch } from "./helpers.ts";
import { confirmInBrowser, decideById } from "./helpers-sharing.ts";
import { FAKE_GITHUB_TOKEN, packFiles, postJson, putBundle, signInUser, skillFiles, type TestUser } from "./helpers-skills.ts";

async function expectSchema<S extends z.ZodType>(response: Response, status: number, schema: S): Promise<z.infer<S>> {
	const text = await response.text();
	expect(response.status, text).toBe(status);
	const parsed = schema.safeParse(JSON.parse(text));
	expect(parsed.success, `${JSON.stringify(parsed.error?.issues)}\n${text}`).toBe(true);
	return parsed.data as z.infer<S>;
}

function confirmationOf(value: unknown): ConfirmationRequired["confirmation_required"] {
	expect(isConfirmationRequired(value), JSON.stringify(value)).toBe(true);
	return (value as ConfirmationRequired).confirmation_required;
}

async function upload(user: TestUser, bundle: Uint8Array): Promise<string> {
	const created = await expectSchema(
		await postJson("/api/v1/uploads", user.token, { size_bytes: bundle.length }),
		201,
		CreateUploadResponseSchema,
	);
	const put = await putBundle(created.url, bundle);
	expect(put.status).toBe(201);
	return created.upload_id;
}

function finalize(user: TestUser, uploadId: string, body: Record<string, unknown> = {}): Promise<Response> {
	return postJson(`/api/v1/uploads/${uploadId}/finalize`, user.token, body);
}

describe("REST responses match the core schemas the CLI parses", () => {
	it("covers the whole CLI surface", async () => {
		const alice = await signInUser("contract-alice@example.com");
		const bob = await signInUser("contract-bob@example.com");
		const id = "@contract-alice/contract-skill";
		const path = "/api/v1/skills/contract-alice/contract-skill";

		// whoami / login
		const me = await expectSchema(await apiFetch("/api/v1/me", alice.token), 200, MeResponseSchema);
		expect(me).toMatchObject({ email: alice.email, handle: "contract-alice" });

		// publish: visibility=company is not applied at publish time, and the message says so
		const files = skillFiles("contract-skill", { extra: { "scripts/run.sh": "#!/bin/sh\necho hi\n" }, executables: ["scripts/run.sh"] });
		const published = await expectSchema(
			await finalize(alice, await upload(alice, await packFiles(files)), { visibility: "company", changelog: "first" }),
			201,
			FinalizeUploadResponseSchema,
		);
		expect(published).toMatchObject({ skill: { id, visibility: "private", latest_version: 1 }, message: expect.stringContaining("share_skill") });

		// search / info
		const mine = await expectSchema(await apiFetch("/api/v1/skills?scope=mine", alice.token), 200, SearchSkillsResponseSchema);
		expect(mine.skills.map((skill) => skill.id)).toEqual([id]);
		await expectSchema(await apiFetch(path, alice.token), 200, GetSkillResponseSchema);

		// share by email / unshare
		const shared = await expectSchema(await postJson(`${path}/share`, alice.token, { emails: [bob.email] }), 200, ShareResponseSchema);
		expect(shared).toMatchObject({ grants: [bob.email], invite_status: { [bob.email]: "already_member" } });
		const unshared = await expectSchema(await postJson(`${path}/unshare`, alice.token, { emails: [bob.email] }), 200, UnshareResponseSchema);
		expect(unshared).toMatchObject({ grants: [], removed: [bob.email] });
		await expectSchema(await postJson(`${path}/share`, alice.token, { emails: [bob.email], visibility: "people" }), 200, ShareResponseSchema);

		// share with the company: 202 → poll → cancelled in the browser → retry returns 200 {cancelled}
		const gate = confirmationOf(
			await expectSchema(await postJson(`${path}/share`, alice.token, { visibility: "company" }), 202, ShareResponseSchema),
		);
		const pending = await expectSchema(await apiFetch(`/api/v1/confirmations/${gate.confirmation_id}`, alice.token), 200, ConfirmationStatusResponseSchema);
		expect(pending).toMatchObject({ id: gate.confirmation_id, status: "pending", action: "share.company" });
		expect((await confirmInBrowser(gate.url, alice.ctx.user, "cancel")).status).toBeLessThan(400);
		const cancelledStatus = await expectSchema(
			await apiFetch(`/api/v1/confirmations/${gate.confirmation_id}`, alice.token),
			200,
			ConfirmationStatusResponseSchema,
		);
		expect(cancelledStatus.status).toBe("cancelled");
		const cancelled = await expectSchema(
			await postJson(`${path}/share`, alice.token, { visibility: "company", confirmation_id: gate.confirmation_id }),
			200,
			ShareResponseSchema,
		);
		expect(isCancelled(cancelled)).toBe(true);

		// bob installs
		const download = await expectSchema(await postJson(`${path}/download`, bob.token, { client: "codex" }), 200, DownloadResponseSchema);
		expect(download.flags.executables).toEqual(["scripts/run.sh"]);
		await expectSchema(await postJson("/api/v1/installs", bob.token, { id, version: 1, client: "codex" }), 200, RecordInstallResponseSchema);

		// updates: one unknown id comes back as unavailable
		await expectSchema(await finalize(alice, await upload(alice, await packFiles(skillFiles("contract-skill", { body: "# v2\n" }))), { changelog: "second" }), 201, FinalizeUploadResponseSchema);
		const updates = await expectSchema(
			await postJson("/api/v1/updates", bob.token, { installed: [{ id, version: 1 }, { id: "@nobody/nothing", version: 1 }] }),
			200,
			CheckUpdatesResponseSchema,
		);
		expect(updates).toMatchObject({ updates: [{ id, installed_version: 1, latest_version: 2 }], unavailable: [{ id: "@nobody/nothing", status: "unavailable" }] });

		// stats, per skill and for all skills
		const stats = await expectSchema(await apiFetch(`${path}/stats`, alice.token), 200, SkillStatsResponseSchema);
		expect(stats).toMatchObject({ id, total_installs: 1, by_client: [{ client: "codex", installs: 1 }] });
		const allStats = await expectSchema(await apiFetch("/api/v1/stats", alice.token), 200, SkillStatsListResponseSchema);
		expect(allStats.skills.map((skill) => skill.id)).toEqual([id]);

		// transfer: 202 → confirm → 200; list; cancel; again → bob accepts
		const transferGate = confirmationOf(
			await expectSchema(await postJson(`${path}/transfer`, alice.token, { to_email: bob.email }), 202, TransferResponseSchema),
		);
		await decideById(alice.ctx.user, transferGate.confirmation_id);
		const offered = await expectSchema(
			await postJson(`${path}/transfer`, alice.token, { to_email: bob.email, confirmation_id: transferGate.confirmation_id }),
			200,
			TransferResponseSchema,
		);
		if (!("transfer" in offered)) throw new Error("expected a transfer");
		expect(offered).toMatchObject({ transfer: { status: "awaiting_recipient" }, notification_status: expect.any(String) });
		const listed = await expectSchema(await apiFetch("/api/v1/transfers", bob.token), 200, ListTransfersResponseSchema);
		expect(listed.transfers).toMatchObject([{ id: offered.transfer.id, direction: "incoming" }]);
		const withdrawn = await expectSchema(await postJson(`/api/v1/transfers/${offered.transfer.id}/cancel`, alice.token, {}), 200, CancelTransferResponseSchema);
		expect(withdrawn.transfer.status).toBe("cancelled");
		const again = confirmationOf(
			await expectSchema(await postJson(`${path}/transfer`, alice.token, { to_email: bob.email }), 202, TransferResponseSchema),
		);
		await decideById(alice.ctx.user, again.confirmation_id);
		const reoffered = await expectSchema(
			await postJson(`${path}/transfer`, alice.token, { to_email: bob.email, confirmation_id: again.confirmation_id }),
			200,
			TransferResponseSchema,
		);
		if (!("transfer" in reoffered)) throw new Error("expected a transfer");
		const accepted = await expectSchema(await postJson(`/api/v1/transfers/${reoffered.transfer.id}`, bob.token, { accept: true }), 200, RespondTransferResponseSchema);
		expect(accepted.transfer.status).toBe("accepted");

		// delete (now bob's): DELETE with a JSON body, 202 → confirm → 200
		const deleteGate = confirmationOf(
			await expectSchema(await apiFetch(path, bob.token, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}" }), 202, DeleteSkillResponseSchema),
		);
		await decideById(bob.ctx.user, deleteGate.confirmation_id);
		const deleted = await expectSchema(
			await apiFetch(path, bob.token, {
				method: "DELETE",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ confirmation_id: deleteGate.confirmation_id }),
			}),
			200,
			DeleteSkillResponseSchema,
		);
		expect(deleted).toMatchObject({ deleted: true, id, message: expect.stringContaining("not removed") });
	});

	it("blocks a publish with findings, then the same upload slot takes acknowledge_findings and confirmation_id", async () => {
		const alice = await signInUser("contract-secrets@example.com");
		const bundle = await packFiles(skillFiles("leaky", { extra: { "notes.md": `token: ${FAKE_GITHUB_TOKEN}\n` } }));
		const uploadId = await upload(alice, bundle);

		const blocked = await expectSchema(await finalize(alice, uploadId), 200, FinalizeUploadResponseSchema);
		expect(isPublishFindings(blocked)).toBe(true);
		const ids = (blocked as { findings: { id: string }[] }).findings.map((finding) => finding.id);
		expect(ids.length).toBeGreaterThan(0);

		const gate = confirmationOf(await expectSchema(await finalize(alice, uploadId, { acknowledge_findings: ids }), 202, FinalizeUploadResponseSchema));
		await decideById(alice.ctx.user, gate.confirmation_id);
		const published = await expectSchema(
			await finalize(alice, uploadId, { acknowledge_findings: ids, confirmation_id: gate.confirmation_id }),
			201,
			FinalizeUploadResponseSchema,
		);
		expect(published).toMatchObject({ skill: { id: "@contract-secrets/leaky", latest_version: 1 } });
	});
});
