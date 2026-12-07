import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { run } from "../src/db.ts";
import { ElicitationUnavailableError } from "../src/mcp/elicit.ts";
import { requireConfirmation } from "../src/services/confirmations.ts";
import { apiFetch, ORIGIN, workerFetch } from "./helpers.ts";
import {
	confirmInBrowser,
	confirmPath,
	createSkill,
	createUser,
	csrfFrom,
	ctxFor,
	decideById,
	jsonBody,
	openConfirmPage,
	sessionCookie,
	signInUser,
	uniqueEmail,
} from "./helpers-sharing.ts";

interface ConfirmationRequired {
	confirmation_required: { confirmation_id: string; url: string; message: string };
}

async function status(token: string, id: string): Promise<string> {
	const response = await apiFetch(`/api/v1/confirmations/${id}`, token);
	expect(response.status).toBe(200);
	return ((await response.json()) as { status: string }).status;
}

describe("confirmation URL flow (REST + browser page)", () => {
	it("create → page → confirm → retry with id → single use", async () => {
		const { token, user } = await signInUser(uniqueEmail("cf-owner"));
		const skill = await createSkill(user, "flow-skill");
		const path = `/api/v1/skills/${skill.id.slice(1)}`;

		const first = await apiFetch(path, token, jsonBody({ method: "DELETE", body: {} }));
		expect(first.status).toBe(202);
		const { confirmation_required: required } = (await first.json()) as ConfirmationRequired;
		expect(required.url).toMatch(/^http:\/\/localhost\/confirm\/[A-Za-z0-9_-]{43}$/);
		expect(required.message).toContain("not removed");
		// The id is not the token.
		expect(required.url).not.toContain(required.confirmation_id);
		expect(await status(token, required.confirmation_id)).toBe("pending");

		// Retrying before confirming is refused, and nothing happens.
		const early = await apiFetch(path, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(early.status).toBe(409);
		expect(((await early.json()) as { error: { code: string } }).error.code).toBe("confirmation_required");

		// Without a session the page sends you to log in.
		const anonymous = await workerFetch(confirmPath(required.url));
		expect(anonymous.status).toBe(302);
		expect(anonymous.headers.get("Location")).toContain("/login?return_to=%2Fconfirm%2F");

		const pageResponse = await openConfirmPage(required.url, user);
		expect(pageResponse.status).toBe(200);
		const pageHtml = await pageResponse.text();
		expect(pageHtml).toContain(skill.id);
		expect(pageHtml).toContain("Copies already installed on people&#39;s machines are not removed.");
		expect(pageResponse.headers.get("Cache-Control")).toBe("no-store");

		const confirmed = await confirmInBrowser(required.url, user);
		expect(confirmed.status).toBe(200);
		expect(await confirmed.text()).toContain("Done");
		expect(await status(token, required.confirmation_id)).toBe("used");
		// The delete has already taken effect without a second API call.
		expect((await apiFetch(path, token)).status).toBe(404);

		// A polling client (CLI / panel) that presents confirmation_id collects the result once.
		const done = await apiFetch(path, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(done.status).toBe(200);
		expect(await done.json()).toMatchObject({ deleted: true, id: skill.id, message: expect.stringContaining("not removed") });
		expect(await status(token, required.confirmation_id)).toBe("used");

		// Single use.
		const again = await apiFetch(path, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(again.status).toBeGreaterThanOrEqual(400);

		const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE actor_id = ? AND action LIKE 'confirmation.%' ORDER BY at, rowid")
			.bind(user.id)
			.all<{ action: string }>();
		expect(audit.results.map((row) => row.action)).toEqual(["confirmation.created", "confirmation.confirmed", "confirmation.used"]);
	});

	it("a confirmation cannot be used twice, even for a second identical action", async () => {
		const owner = await createUser(uniqueEmail("cf-twice"));
		const ctx = ctxFor(owner);
		const request = { action: "share.company" as const, message: "m", payload: { skill: "@x/y" } };
		const created = await requireConfirmation(ctx, request);
		expect(created.status).toBe("required");
		const id = created.status === "required" ? created.confirmation_required.confirmation_id : "";
		await decideById(owner, id);
		const results = await Promise.allSettled([
			requireConfirmation(ctx, { ...request, confirmationId: id }),
			requireConfirmation(ctx, { ...request, confirmationId: id }),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
	});

	it("another user cannot see, confirm or use someone else's confirmation", async () => {
		const { token: ownerToken, user: owner } = await signInUser(uniqueEmail("cf-mine"));
		const { token: otherToken, user: other } = await signInUser(uniqueEmail("cf-other"));
		const skill = await createSkill(owner, "not-yours");
		const response = await apiFetch(`/api/v1/skills/${skill.id.slice(1)}`, ownerToken, jsonBody({ method: "DELETE" }));
		const { confirmation_required: required } = (await response.json()) as ConfirmationRequired;

		const pageResponse = await openConfirmPage(required.url, other);
		expect(pageResponse.status).toBe(403);
		const pageHtml = await pageResponse.text();
		expect(pageHtml).not.toContain(skill.id);
		expect(pageHtml).not.toContain('name="csrf"');

		// Even with the owner's CSRF token, the other user's POST is refused.
		const ownerPage = await openConfirmPage(required.url, owner);
		const csrf = csrfFrom(await ownerPage.text());
		const post = await workerFetch(confirmPath(required.url), {
			method: "POST",
			headers: { Cookie: await sessionCookie(other), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ csrf, decision: "confirm" }),
		});
		expect(post.status).toBe(403);
		expect(await status(ownerToken, required.confirmation_id)).toBe("pending");

		// Status polling and retry by the other user see nothing.
		expect((await apiFetch(`/api/v1/confirmations/${required.confirmation_id}`, otherToken)).status).toBe(404);
		await confirmInBrowser(required.url, owner);
		await expect(
			requireConfirmation(ctxFor(other), {
				action: "skill.delete",
				message: "x",
				payload: { skill: skill.id, skill_uuid: skill.uuid },
				confirmationId: required.confirmation_id,
			}),
		).rejects.toMatchObject({ code: "not_found" });
		expect(await status(ownerToken, required.confirmation_id)).toBe("used");
	});

	it("rejects a confirmation used for a different payload or action", async () => {
		const { token, user } = await signInUser(uniqueEmail("cf-mismatch"));
		const a = await createSkill(user, "skill-a");
		const b = await createSkill(user, "skill-b");
		const response = await apiFetch(`/api/v1/skills/${a.id.slice(1)}`, token, jsonBody({ method: "DELETE" }));
		const { confirmation_required: required } = (await response.json()) as ConfirmationRequired;
		await confirmInBrowser(required.url, user);

		const wrongSkill = await apiFetch(`/api/v1/skills/${b.id.slice(1)}`, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(wrongSkill.status).toBe(400);
		expect(((await wrongSkill.json()) as { error: { code: string } }).error.code).toBe("invalid_request");

		const wrongAction = await apiFetch(
			`/api/v1/skills/${a.id.slice(1)}/share`,
			token,
			jsonBody({ body: { visibility: "company", confirmation_id: required.confirmation_id } }),
		);
		expect(wrongAction.status).toBe(400);

		// Still collectible once for the action it was given for.
		expect(await status(token, required.confirmation_id)).toBe("used");
		const ok = await apiFetch(`/api/v1/skills/${a.id.slice(1)}`, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(ok.status).toBe(200);
		expect((await apiFetch(`/api/v1/skills/${b.id.slice(1)}/share`, token, jsonBody({ body: {} }))).status).toBe(200);
	});

	it("completes share.company and transfer.send directly on browser confirm", async () => {
		const { token, user } = await signInUser(uniqueEmail("cf-direct"));
		const recipient = await createUser(uniqueEmail("cf-direct-to"));
		const skill = await createSkill(user, "direct-skill");
		const base = `/api/v1/skills/${skill.id.slice(1)}`;

		const shareReq = await apiFetch(`${base}/share`, token, jsonBody({ body: { visibility: "company" } }));
		expect(shareReq.status).toBe(202);
		const { confirmation_required: shareGate } = (await shareReq.json()) as ConfirmationRequired;
		const sharePage = await confirmInBrowser(shareGate.url, user);
		expect(sharePage.status).toBe(200);
		expect(await sharePage.text()).toContain("Done");
		const afterShare = await env.DB.prepare("SELECT visibility FROM skills WHERE id = ?").bind(skill.uuid).first<{ visibility: string }>();
		expect(afterShare?.visibility).toBe("company");

		const transferReq = await apiFetch(`${base}/transfer`, token, jsonBody({ body: { to_email: recipient.email } }));
		expect(transferReq.status).toBe(202);
		const { confirmation_required: transferGate } = (await transferReq.json()) as ConfirmationRequired;
		const transferPage = await confirmInBrowser(transferGate.url, user);
		expect(transferPage.status).toBe(200);
		expect(await transferPage.text()).toContain("Done");
		const transferRow = await env.DB.prepare("SELECT status, to_email FROM transfers WHERE skill_id = ?").bind(skill.uuid).first<{ status: string; to_email: string }>();
		expect(transferRow).toEqual({ status: "awaiting_recipient", to_email: recipient.email });
	});

	it("expires after 15 minutes", async () => {
		const { token, user } = await signInUser(uniqueEmail("cf-expiry"));
		const skill = await createSkill(user, "expiring");
		const path = `/api/v1/skills/${skill.id.slice(1)}`;
		const response = await apiFetch(path, token, jsonBody({ method: "DELETE" }));
		const { confirmation_required: required } = (await response.json()) as ConfirmationRequired;

		const row = await env.DB.prepare("SELECT created_at, expires_at FROM confirmations WHERE user_id = ?").bind(user.id).first<{ created_at: string; expires_at: string }>();
		expect(Date.parse(row!.expires_at) - Date.parse(row!.created_at)).toBe(15 * 60_000);

		await decideById(user, required.confirmation_id);
		await run(env.DB, "UPDATE confirmations SET expires_at = ? WHERE user_id = ?", new Date(Date.now() - 1000).toISOString(), user.id);
		expect(await status(token, required.confirmation_id)).toBe("expired");
		const retry = await apiFetch(path, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(retry.status).toBe(410);

		const pageResponse = await openConfirmPage(required.url, user);
		expect(await pageResponse.text()).toContain("Expired");
	});

	it("an expired pending confirmation cannot be confirmed on the page", async () => {
		const user = await createUser(uniqueEmail("cf-expired-page"));
		const created = await requireConfirmation(ctxFor(user), { action: "skill.delete", message: "m", payload: { skill: "@a/b" } });
		if (created.status !== "required") throw new Error("expected required");
		const pageResponse = await openConfirmPage(created.confirmation_required.url, user);
		const csrf = csrfFrom(await pageResponse.text());
		await run(env.DB, "UPDATE confirmations SET expires_at = ? WHERE user_id = ?", new Date(Date.now() - 1000).toISOString(), user.id);
		const post = await workerFetch(confirmPath(created.confirmation_required.url), {
			method: "POST",
			headers: { Cookie: await sessionCookie(user), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ csrf, decision: "confirm" }),
		});
		expect(await post.text()).toContain("Expired");
	});

	it("refuses cross-site, token-less and session-less POSTs (CSRF)", async () => {
		const user = await createUser(uniqueEmail("cf-csrf"));
		const created = await requireConfirmation(ctxFor(user), { action: "skill.delete", message: "m", payload: { skill: "@a/b" } });
		if (created.status !== "required") throw new Error("expected required");
		const url = created.confirmation_required.url;
		const csrf = csrfFrom(await (await openConfirmPage(url, user)).text());
		const cookie = await sessionCookie(user);
		const form = "application/x-www-form-urlencoded";

		const crossSite = await workerFetch(confirmPath(url), {
			method: "POST",
			headers: { Cookie: cookie, Origin: "https://evil.example", "Content-Type": form },
			body: new URLSearchParams({ csrf, decision: "confirm" }),
		});
		expect(crossSite.status).toBe(403);

		const crossSiteNoOrigin = await workerFetch(confirmPath(url), {
			method: "POST",
			headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site", "Content-Type": form },
			body: new URLSearchParams({ csrf, decision: "confirm" }),
		});
		expect(crossSiteNoOrigin.status).toBe(403);

		const noToken = await workerFetch(confirmPath(url), {
			method: "POST",
			headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": form },
			body: new URLSearchParams({ decision: "confirm" }),
		});
		expect(noToken.status).toBe(403);

		const badToken = await workerFetch(confirmPath(url), {
			method: "POST",
			headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": form },
			body: new URLSearchParams({ csrf: csrf.slice(0, -2) + "xx", decision: "confirm" }),
		});
		expect(badToken.status).toBe(403);

		const noSession = await workerFetch(confirmPath(url), {
			method: "POST",
			headers: { Origin: ORIGIN, "Content-Type": form },
			body: new URLSearchParams({ csrf, decision: "confirm" }),
		});
		expect(noSession.status).toBe(401);

		const loaded = await env.DB.prepare("SELECT payload_json FROM confirmations WHERE user_id = ?").bind(user.id).first<{ payload_json: string }>();
		expect(JSON.parse(loaded!.payload_json)).toMatchObject({ state: "pending" });
	});

	it("cancel on the page makes the retry a no-op cancellation", async () => {
		const { token, user } = await signInUser(uniqueEmail("cf-cancel"));
		const skill = await createSkill(user, "keep-me");
		const path = `/api/v1/skills/${skill.id.slice(1)}`;
		const response = await apiFetch(path, token, jsonBody({ method: "DELETE" }));
		const { confirmation_required: required } = (await response.json()) as ConfirmationRequired;
		const cancelled = await confirmInBrowser(required.url, user, "cancel");
		expect(await cancelled.text()).toContain("Cancelled");
		expect(await status(token, required.confirmation_id)).toBe("cancelled");

		const retry = await apiFetch(path, token, jsonBody({ method: "DELETE", body: { confirmation_id: required.confirmation_id } }));
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({ cancelled: true });
		const row = await env.DB.prepare("SELECT deleted_at FROM skills WHERE id = ?").bind(skill.uuid).first<{ deleted_at: string | null }>();
		expect(row!.deleted_at).toBeNull();
	});

	it("unknown or malformed tokens and ids are not found", async () => {
		const { token, user } = await signInUser(uniqueEmail("cf-unknown"));
		const pageResponse = await workerFetch(`/confirm/${"A".repeat(43)}`, { headers: { Cookie: await sessionCookie(user), Accept: "text/html" } });
		expect(pageResponse.status).toBe(404);
		expect((await workerFetch("/confirm/short", { headers: { Cookie: await sessionCookie(user), Accept: "text/html" } })).status).toBe(404);
		expect((await apiFetch(`/api/v1/confirmations/${"B".repeat(43)}`, token)).status).toBe(404);
		expect((await apiFetch("/api/v1/confirmations/nope", token)).status).toBe(404);
	});

	it("falls back to the URL flow when elicitation is unavailable, and maps elicitation answers", async () => {
		const user = await createUser(uniqueEmail("cf-elicit"));
		const ctx = ctxFor(user);
		const base = { action: "skill.delete" as const, message: "Delete it?", payload: { skill: "@a/b" } };
		const unavailable = await requireConfirmation(ctx, {
			...base,
			elicit: async () => {
				throw new ElicitationUnavailableError("nope");
			},
		});
		expect(unavailable.status).toBe("required");
		expect(await requireConfirmation(ctx, { ...base, elicit: async () => "accept" })).toEqual({ status: "confirmed" });
		expect(await requireConfirmation(ctx, { ...base, elicit: async () => "decline" })).toEqual({ status: "declined" });
		await expect(
			requireConfirmation(ctx, {
				...base,
				elicit: async () => {
					throw new Error("unexpected");
				},
			}),
		).rejects.toThrow("unexpected");
	});

	it("payload key order does not matter, values do", async () => {
		const user = await createUser(uniqueEmail("cf-canon"));
		const ctx = ctxFor(user);
		const created = await requireConfirmation(ctx, { action: "publish.ack_findings", message: "m", payload: { a: 1, b: { y: 2, x: 1 } } });
		if (created.status !== "required") throw new Error("expected required");
		const id = created.confirmation_required.confirmation_id;
		await decideById(user, id);
		await expect(requireConfirmation(ctx, { action: "publish.ack_findings", message: "m", payload: { a: 2, b: { x: 1, y: 2 } }, confirmationId: id })).rejects.toMatchObject({
			code: "invalid_request",
		});
		expect(await requireConfirmation(ctx, { action: "publish.ack_findings", message: "other text", payload: { b: { x: 1, y: 2 }, a: 1 }, confirmationId: id })).toEqual({
			status: "confirmed",
		});
	});
});
