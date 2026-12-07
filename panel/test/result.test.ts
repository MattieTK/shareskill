import { describe, expect, it } from "vitest";
import { asSnapshot, classifyResult, parseEmails, successMessage, withConfirmation } from "../src/result.ts";
import { CONFIRMATION, confirmationResult, errorResult, okResult, snapshot } from "./fixtures.ts";

const share = { name: "share_skill", arguments: { id: "@ana/deploy", visibility: "company" } };

describe("classifyResult", () => {
	it("reads {error:{code,message}} from isError results", () => {
		expect(classifyResult(share, errorResult("forbidden", "Only the owner of @ana/deploy can do this"))).toEqual({
			kind: "error",
			code: "forbidden",
			message: "Only the owner of @ana/deploy can do this",
		});
	});

	it("falls back to the raw text of a non-JSON error", () => {
		expect(classifyResult(share, { isError: true, content: [{ type: "text", text: "boom" }] })).toMatchObject({ kind: "error", message: "boom" });
	});

	it("recognizes confirmation_required (structured or text-only)", () => {
		expect(classifyResult(share, confirmationResult())).toEqual({ kind: "confirmation", confirmation: CONFIRMATION });
		const textOnly = { content: [{ type: "text", text: JSON.stringify({ confirmation_required: CONFIRMATION }) }] };
		expect(classifyResult(share, textOnly)).toEqual({ kind: "confirmation", confirmation: CONFIRMATION });
	});

	it("treats an incomplete confirmation_required as a plain result, never as a confirmation", () => {
		const outcome = classifyResult(share, okResult({ confirmation_required: { url: "https://x" } }));
		expect(outcome.kind).toBe("ok");
	});

	it("recognizes cancelled", () => {
		expect(classifyResult(share, okResult({ cancelled: true, message: "Cancelled: declined." }))).toEqual({
			kind: "cancelled",
			message: "Cancelled: declined.",
		});
	});

	it("reports an unparseable success as an error", () => {
		expect(classifyResult(share, { content: [{ type: "text", text: "not json" }] }).kind).toBe("error");
	});
});

describe("successMessage", () => {
	it("share_skill: effect plus invite notes", () => {
		const message = successMessage(
			{ name: "share_skill", arguments: {} },
			{ effect: "Visible to you and 2 people.", invite_status: { "new@example.com": "sent", "bo@example.com": "already_member" } },
		);
		expect(message).toBe("Visible to you and 2 people. Invite email sent to new@example.com (not signed up yet).");
	});

	it("delete_skill passes the server message through (it states installed copies stay)", () => {
		const message = successMessage({ name: "delete_skill", arguments: {} }, { message: "Deleted @a/b. Copies already installed on people's machines are not removed." });
		expect(message).toContain("not removed");
	});

	it("set_skill_listed shows the server's effect, else a message based on the argument", () => {
		expect(successMessage({ name: "set_skill_listed", arguments: { listed: true } }, { effect: "@a/b is in your MCP skill list." })).toBe("@a/b is in your MCP skill list.");
		expect(successMessage({ name: "set_skill_listed", arguments: { listed: true } }, {})).toMatch(/Added/);
		expect(successMessage({ name: "set_skill_listed", arguments: { listed: false } }, {})).toMatch(/Removed/);
	});
});

describe("helpers", () => {
	it("withConfirmation adds confirmation_id and keeps the original arguments", () => {
		expect(withConfirmation(share, CONFIRMATION)).toEqual({ name: "share_skill", arguments: { ...share.arguments, confirmation_id: "cid-123" } });
		expect(share.arguments).not.toHaveProperty("confirmation_id");
	});

	it("parseEmails normalizes, dedupes and reports bad entries", () => {
		expect(parseEmails(" Bo@Example.com, cy@example.com;bo@example.com  nope ")).toEqual({
			emails: ["bo@example.com", "cy@example.com"],
			invalid: ["nope"],
		});
	});

	it("asSnapshot accepts snapshots and rejects other objects", () => {
		expect(asSnapshot(snapshot())).toBeTruthy();
		expect(asSnapshot({ me: {} })).toBeUndefined();
		expect(asSnapshot(null)).toBeUndefined();
	});
});
