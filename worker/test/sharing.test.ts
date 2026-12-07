import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { newId, run } from "../src/db.ts";
import { deleteSkill } from "../src/services/deletion.ts";
import { SENDER_DAILY_LIMIT } from "../src/services/invites.ts";
import { shareSkill, unshareSkill, type ShareSkillResult } from "../src/services/sharing.ts";
import { loadVisibleSkill } from "../src/services/skill-access.ts";
import { transferSkill } from "../src/services/transfers.ts";
import { apiFetch } from "./helpers.ts";
import { auditActions, captureEmails, createSkill, createUser, ctxFor, decideById, jsonBody, signInUser, uniqueEmail } from "./helpers-sharing.ts";

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
});

function capture(options: { fail?: boolean } = {}) {
	const captured = captureEmails(options);
	restore = captured.restore;
	return captured.sent;
}

describe("share_skill / unshare_skill", () => {
	it("adds grants idempotently, normalizes emails and states the effect", async () => {
		const sent = capture();
		const owner = await createUser(uniqueEmail("sh-owner"), "Sam Owner");
		const member = await createUser(uniqueEmail("sh-member"));
		const skill = await createSkill(owner, "grants");
		const ctx = ctxFor(owner);

		const privateShare = (await shareSkill(ctx, { id: skill.id, emails: [` ${member.email.toUpperCase()} `], visibility: "private" })) as ShareSkillResult;
		expect(privateShare.grants).toEqual([member.email]);
		expect(privateShare.visibility).toBe("private");
		expect(privateShare.effect).toContain("do not apply");
		await expect(loadVisibleSkill(ctxFor(member), skill.id)).rejects.toMatchObject({ code: "not_found" });

		const people = (await shareSkill(ctx, { id: skill.id, emails: [member.email], visibility: "people" })) as ShareSkillResult;
		expect(people.added).toEqual([]);
		expect(people.grants).toEqual([member.email]);
		expect(people.effect).toContain(member.email);
		expect(people.invite_status).toEqual({ [member.email]: "already_member" });
		expect(people.skill).toMatchObject({ id: skill.id, access: "owner", visibility: "people", author: { email: owner.email } });
		await expect(loadVisibleSkill(ctxFor(member), skill.id)).resolves.toMatchObject({ id: skill.uuid });
		expect(sent).toHaveLength(0);

		// Private again: grants kept but no longer apply; people again: they do.
		await shareSkill(ctx, { id: skill.id, visibility: "private" });
		await expect(loadVisibleSkill(ctxFor(member), skill.id)).rejects.toMatchObject({ code: "not_found" });
		await shareSkill(ctx, { id: skill.id, visibility: "people" });
		await expect(loadVisibleSkill(ctxFor(member), skill.id)).resolves.toBeTruthy();

		const unshared = await unshareSkill(ctx, { id: skill.id, emails: [member.email] });
		expect(unshared).toMatchObject({ grants: [], removed: [member.email] });
		await expect(loadVisibleSkill(ctxFor(member), skill.id)).rejects.toMatchObject({ code: "not_found" });

		expect(await auditActions(skill.uuid)).toEqual([
			"skill.shared",
			"skill.visibility_changed",
			"skill.visibility_changed",
			"skill.visibility_changed",
			"skill.unshared",
		]);
	});

	it("only accepts COMPANY_DOMAINS addresses and names the bad ones", async () => {
		const owner = await createUser(uniqueEmail("sh-domain"));
		const skill = await createSkill(owner, "domains");
		const ok = uniqueEmail("ok", "example.org");
		await expect(shareSkill(ctxFor(owner), { id: skill.id, emails: [ok, "eve@evil.com", "bob@sub.example.com"] })).rejects.toMatchObject({
			code: "invalid_request",
			message: expect.stringContaining("eve@evil.com"),
			details: { invalid_emails: ["bob@sub.example.com", "eve@evil.com"] },
		});
		// Nothing was granted.
		const grants = await env.DB.prepare("SELECT COUNT(*) AS n FROM grants WHERE skill_id = ?").bind(skill.uuid).first<{ n: number }>();
		expect(grants!.n).toBe(0);

		const { token, user } = await signInUser(uniqueEmail("sh-rest-domain"));
		const restSkill = await createSkill(user, "rest-domains");
		const response = await apiFetch(`/api/v1/skills/${restSkill.id.slice(1)}/share`, token, jsonBody({ body: { emails: ["x@gmail.com"] } }));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { invalid_emails: ["x@gmail.com"] } } });
	});

	it("company visibility requires a confirmation; people/private do not", async () => {
		const owner = await createUser(uniqueEmail("sh-company"));
		const skill = await createSkill(owner, "company-wide");
		const ctx = ctxFor(owner);
		expect(await shareSkill(ctx, { id: skill.id, visibility: "people" })).toMatchObject({ visibility: "people" });

		const required = await shareSkill(ctx, { id: skill.id, visibility: "company" });
		expect(required).toMatchObject({ confirmation_required: { message: expect.stringContaining("everyone at the company") } });
		const id = (required as { confirmation_required: { confirmation_id: string } }).confirmation_required.confirmation_id;
		await decideById(owner, id);
		expect(await shareSkill(ctx, { id: skill.id, visibility: "company", confirmation_id: id })).toMatchObject({
			visibility: "company",
			effect: expect.stringContaining("everyone"),
		});
		// Already company: no new confirmation needed.
		expect(await shareSkill(ctx, { id: skill.id, visibility: "company" })).toMatchObject({ visibility: "company" });
	});

	it("non-owners cannot share, unshare, transfer or delete", async () => {
		const owner = await createUser(uniqueEmail("sh-o"));
		const grantee = await createUser(uniqueEmail("sh-g"));
		const stranger = await createUser(uniqueEmail("sh-s"));
		const skill = await createSkill(owner, "owned", { visibility: "people" });
		await shareSkill(ctxFor(owner), { id: skill.id, emails: [grantee.email] });

		// Visible but not owned → forbidden; invisible → not_found (no existence leak).
		for (const [user, code] of [
			[grantee, "forbidden"],
			[stranger, "not_found"],
		] as const) {
			const ctx = ctxFor(user);
			await expect(shareSkill(ctx, { id: skill.id, visibility: "company" })).rejects.toMatchObject({ code });
			await expect(unshareSkill(ctx, { id: skill.id, emails: [grantee.email] })).rejects.toMatchObject({ code });
			await expect(transferSkill(ctx, { id: skill.id, to_email: stranger.email })).rejects.toMatchObject({ code });
			await expect(deleteSkill(ctx, { id: skill.id })).rejects.toMatchObject({ code });
		}

		const { token } = await signInUser(uniqueEmail("sh-rest-s"));
		const path = `/api/v1/skills/${skill.id.slice(1)}`;
		expect((await apiFetch(`${path}/share`, token, jsonBody({ body: { visibility: "company" } }))).status).toBe(404);
		expect((await apiFetch(path, token, jsonBody({ method: "DELETE" }))).status).toBe(404);
		expect((await apiFetch(`${path}/transfer`, token, jsonBody({ body: { to_email: owner.email } }))).status).toBe(404);
		const confirmations = await env.DB.prepare("SELECT COUNT(*) AS n FROM confirmations WHERE user_id IN (?, ?)").bind(grantee.id, stranger.id).first<{ n: number }>();
		expect(confirmations!.n).toBe(0);
	});
});

describe("invites", () => {
	it("invites people who have not signed up, with no skill content", async () => {
		const sent = capture();
		const owner = await createUser(uniqueEmail("inv-owner"), "Jane Sharer");
		const member = await createUser(uniqueEmail("inv-member"));
		const newcomer = uniqueEmail("inv-new");
		const skill = await createSkill(owner, "invite-me", { visibility: "people" });

		const result = (await shareSkill(ctxFor(owner), { id: skill.id, emails: [member.email, newcomer] })) as ShareSkillResult;
		expect(result.invited).toEqual([newcomer]);
		expect(result.invite_status).toEqual({ [member.email]: "already_member", [newcomer]: "sent" });
		expect(sent).toHaveLength(1);
		const email = sent[0]!;
		expect(email.to).toBe(newcomer);
		expect(email.from.email).toBe(env.INVITE_FROM);
		expect(email.subject).toContain(`Jane Sharer (${owner.email}) shared the skill ${skill.id} with you on skillshare`);
		expect(email.text).toContain("http://localhost/");
		expect(email.html).toContain(skill.id);
		expect(email.text).not.toContain("Test skill"); // no description / content
		expect(email.html).not.toContain("Test skill");
		expect(await auditActions(skill.uuid)).toContain("invite.sent");
	});

	it("sharing a private skill by email switches it to people and invites", async () => {
		const sent = capture();
		const owner = await createUser(uniqueEmail("inv-private"));
		const skill = await createSkill(owner, "was-private");
		const newcomer = uniqueEmail("inv-p-new");
		const result = (await shareSkill(ctxFor(owner), { id: skill.id, emails: [newcomer] })) as ShareSkillResult;
		expect(result.visibility).toBe("people");
		expect(result.invite_status).toEqual({ [newcomer]: "sent" });
		expect(sent).toHaveLength(1);
	});

	it("does not invite when the owner explicitly keeps the skill private", async () => {
		const sent = capture();
		const owner = await createUser(uniqueEmail("inv-keep-private"));
		const skill = await createSkill(owner, "still-private");
		const newcomer = uniqueEmail("inv-kp-new");
		const result = (await shareSkill(ctxFor(owner), { id: skill.id, emails: [newcomer], visibility: "private" })) as ShareSkillResult;
		expect(result.visibility).toBe("private");
		expect(result.invite_status).toEqual({ [newcomer]: "skipped_private" });
		expect(sent).toHaveLength(0);
	});

	it("sends at most one invite per recipient per 24 h", async () => {
		const sent = capture();
		const a = await createUser(uniqueEmail("inv-a"));
		const b = await createUser(uniqueEmail("inv-b"));
		const newcomer = uniqueEmail("inv-once");
		const s1 = await createSkill(a, "first", { visibility: "people" });
		const s2 = await createSkill(b, "second", { visibility: "people" });
		expect(((await shareSkill(ctxFor(a), { id: s1.id, emails: [newcomer] })) as ShareSkillResult).invite_status[newcomer]).toBe("sent");
		expect(((await shareSkill(ctxFor(b), { id: s2.id, emails: [newcomer] })) as ShareSkillResult).invite_status[newcomer]).toBe("rate_limited_recipient");
		expect(sent).toHaveLength(1);

		// 24 h later it can be sent again.
		await run(env.DB, "UPDATE invites SET last_sent_at = ? WHERE email = ?", new Date(Date.now() - 25 * 3600_000).toISOString(), newcomer);
		expect(((await shareSkill(ctxFor(b), { id: s2.id, emails: [newcomer] })) as ShareSkillResult).invite_status[newcomer]).toBe("sent");
		const row = await env.DB.prepare("SELECT sent_count FROM invites WHERE email = ?").bind(newcomer).first<{ sent_count: number }>();
		expect(row!.sent_count).toBe(2);
	});

	it("sends at most 50 invites per sender per day", async () => {
		const sent = capture();
		const owner = await createUser(uniqueEmail("inv-limit"));
		const skill = await createSkill(owner, "popular", { visibility: "people" });
		const now = new Date().toISOString();
		const statements = Array.from({ length: SENDER_DAILY_LIMIT }, () =>
			env.DB.prepare("INSERT INTO audit_log (id, at, actor_id, action, skill_id, target_email, detail_json) VALUES (?, ?, ?, 'invite.sent', ?, ?, '{}')").bind(
				newId(),
				now,
				owner.id,
				skill.uuid,
				uniqueEmail("seed"),
			),
		);
		await env.DB.batch(statements);
		const newcomer = uniqueEmail("inv-over");
		const result = (await shareSkill(ctxFor(owner), { id: skill.id, emails: [newcomer] })) as ShareSkillResult;
		expect(result.invite_status[newcomer]).toBe("rate_limited_sender");
		expect(result.grants).toContain(newcomer); // the share itself still happened
		expect(sent).toHaveLength(0);
	});

	it("a failed send does not fail the share; it is audited and can be retried", async () => {
		capture({ fail: true });
		const owner = await createUser(uniqueEmail("inv-fail"));
		const skill = await createSkill(owner, "flaky", { visibility: "people" });
		const newcomer = uniqueEmail("inv-f-new");
		const result = (await shareSkill(ctxFor(owner), { id: skill.id, emails: [newcomer] })) as ShareSkillResult;
		expect(result.invite_status[newcomer]).toBe("failed");
		expect(result.grants).toEqual([newcomer]);
		const audit = await env.DB.prepare("SELECT detail_json FROM audit_log WHERE skill_id = ? AND action = 'invite.failed'").bind(skill.uuid).first<{ detail_json: string }>();
		expect(JSON.parse(audit!.detail_json)).toEqual({ error: "E_DELIVERY_FAILED" });

		restore?.();
		const sent = capture();
		const retry = (await shareSkill(ctxFor(owner), { id: skill.id, emails: [newcomer] })) as ShareSkillResult;
		expect(retry.invite_status[newcomer]).toBe("sent");
		expect(sent).toHaveLength(1);
	});
});

describe("delete", () => {
	it("hides the skill, removes bundles, keeps grants and audit, cancels open transfers", async () => {
		const sent = capture();
		const owner = await createUser(uniqueEmail("del-owner"));
		const grantee = await createUser(uniqueEmail("del-grantee"));
		const skill = await createSkill(owner, "to-delete", { visibility: "people", versions: 3 });
		const ctx = ctxFor(owner);
		await shareSkill(ctx, { id: skill.id, emails: [grantee.email] });
		await expect(loadVisibleSkill(ctxFor(grantee), skill.id)).resolves.toBeTruthy();

		const offer = await transferSkill(ctx, { id: skill.id, to_email: grantee.email });
		await decideById(owner, (offer as { confirmation_required: { confirmation_id: string } }).confirmation_required.confirmation_id);
		await transferSkill(ctx, {
			id: skill.id,
			to_email: grantee.email,
			confirmation_id: (offer as { confirmation_required: { confirmation_id: string } }).confirmation_required.confirmation_id,
		});
		expect(sent).toHaveLength(1);

		const required = await deleteSkill(ctx, { id: skill.id });
		expect(required).toMatchObject({ confirmation_required: { message: expect.stringContaining("Copies already installed on people's machines are not removed.") } });
		const id = (required as { confirmation_required: { confirmation_id: string } }).confirmation_required.confirmation_id;
		await decideById(owner, id);
		const result = await deleteSkill(ctx, { id: skill.id, confirmation_id: id });
		expect(result).toMatchObject({ deleted: true, id: skill.id, message: expect.stringContaining("not removed"), cancelled_transfers: [expect.any(String)] });

		await expect(loadVisibleSkill(ctxFor(grantee), skill.id)).rejects.toMatchObject({ code: "not_found" });
		await expect(loadVisibleSkill(ctx, skill.id)).rejects.toMatchObject({ code: "not_found" });
		for (const key of skill.r2Keys) expect(await env.BUNDLES.head(key)).toBeNull();
		const grants = await env.DB.prepare("SELECT COUNT(*) AS n FROM grants WHERE skill_id = ?").bind(skill.uuid).first<{ n: number }>();
		expect(grants!.n).toBe(1);
		const transfer = await env.DB.prepare("SELECT status FROM transfers WHERE skill_id = ?").bind(skill.uuid).first<{ status: string }>();
		expect(transfer!.status).toBe("cancelled");
		const actions = await auditActions(skill.uuid);
		expect(actions).toEqual(expect.arrayContaining(["skill.shared", "transfer.requested", "transfer.confirmed", "skill.deleted", "transfer.cancelled"]));
		expect(actions.indexOf("skill.shared")).toBeLessThan(actions.indexOf("skill.deleted"));
	});
});
