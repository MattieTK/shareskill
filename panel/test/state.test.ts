import { describe, expect, it } from "vitest";
import { counts, filterAvailable, initialState, listBadge, openTransferFor, reducer, type PanelState } from "../src/state.ts";
import { CONFIRMATION, snapshot } from "./fixtures.ts";

const call = { name: "delete_skill", arguments: { id: "@ana/deploy" } };
const KEY = "delete:@ana/deploy";

function started(): PanelState {
	return reducer(reducer(initialState, { type: "snapshot/loaded", snapshot: snapshot() }), { type: "op/start", key: KEY, call });
}

describe("snapshot lifecycle", () => {
	it("starts loading, then ready", () => {
		expect(initialState.phase).toBe("loading");
		const state = reducer(initialState, { type: "snapshot/loaded", snapshot: snapshot() });
		expect(state.phase).toBe("ready");
		expect(state.snapshot?.my_skills).toHaveLength(2);
	});

	it("an initial load failure is a page error; a later one keeps the data", () => {
		expect(reducer(initialState, { type: "snapshot/failed", message: "nope" })).toMatchObject({ phase: "error", loadError: "nope" });
		const ready = reducer(initialState, { type: "snapshot/loaded", snapshot: snapshot() });
		const failed = reducer({ ...ready, refreshing: true }, { type: "snapshot/failed", message: "offline" });
		expect(failed).toMatchObject({ phase: "ready", loadError: "offline", refreshing: false });
		expect(failed.snapshot).toBe(ready.snapshot);
	});

	it("a successful reload clears the error", () => {
		const ready = reducer(initialState, { type: "snapshot/loaded", snapshot: snapshot() });
		const failed = reducer(ready, { type: "snapshot/failed", message: "offline" });
		expect(reducer(failed, { type: "snapshot/loaded", snapshot: snapshot() }).loadError).toBeNull();
	});
});

describe("ops", () => {
	it("success and errors carry their message", () => {
		const ok = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "ok", data: {}, message: "Deleted." } });
		expect(ok.ops[KEY]).toMatchObject({ status: "success", message: "Deleted." });
		const err = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "error", code: "forbidden", message: "Only the owner" } });
		expect(err.ops[KEY]).toMatchObject({ status: "error", message: "Only the owner" });
	});

	it("cancelled is a notice", () => {
		const state = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "cancelled", message: "Cancelled." } });
		expect(state.ops[KEY]).toMatchObject({ status: "notice", message: "Cancelled." });
	});

	it("confirmation flow: confirm → opened → re-call (running keeps the box) → success", () => {
		let state = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "confirmation", confirmation: CONFIRMATION } });
		expect(state.ops[KEY]).toMatchObject({ status: "confirm", confirmation: CONFIRMATION, call });
		state = reducer(state, { type: "op/opened", key: KEY });
		expect(state.ops[KEY]?.opened).toBe(true);
		state = reducer(state, { type: "op/start", key: KEY, call, retryingConfirmation: true });
		expect(state.ops[KEY]).toMatchObject({ status: "running", confirmation: CONFIRMATION, opened: true, call });
		state = reducer(state, { type: "op/result", key: KEY, outcome: { kind: "ok", data: {}, message: "Deleted." } });
		expect(state.ops[KEY]).toEqual({ status: "success", call, message: "Deleted." });
	});

	it("'not confirmed yet' keeps the confirmation open with a note", () => {
		let state = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "confirmation", confirmation: CONFIRMATION } });
		state = reducer(state, { type: "op/start", key: KEY, call, retryingConfirmation: true });
		state = reducer(state, {
			type: "op/result",
			key: KEY,
			outcome: { kind: "error", code: "confirmation_required", message: "Not confirmed yet" },
		});
		expect(state.ops[KEY]).toMatchObject({ status: "confirm", confirmation: CONFIRMATION, confirmationNote: "Not confirmed yet" });
	});

	it("an expired or used confirmation ends the flow with the error", () => {
		let state = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "confirmation", confirmation: CONFIRMATION } });
		state = reducer(state, { type: "op/start", key: KEY, call, retryingConfirmation: true });
		state = reducer(state, { type: "op/result", key: KEY, outcome: { kind: "error", code: "gone", message: "This confirmation has expired." } });
		expect(state.ops[KEY]).toEqual({ status: "error", call, message: "This confirmation has expired." });
	});

	it("a fresh start drops any previous confirmation", () => {
		let state = reducer(started(), { type: "op/result", key: KEY, outcome: { kind: "confirmation", confirmation: CONFIRMATION } });
		state = reducer(state, { type: "op/start", key: KEY, call });
		expect(state.ops[KEY]?.confirmation).toBeUndefined();
	});

	it("results for unknown ops are ignored; dismiss removes the op", () => {
		const state = started();
		expect(reducer(state, { type: "op/result", key: "nope", outcome: { kind: "ok", data: {}, message: "" } })).toBe(state);
		expect(reducer(state, { type: "op/dismiss", key: KEY }).ops).toEqual({});
	});
});

describe("selectors", () => {
	it("counts", () => {
		expect(counts(snapshot())).toEqual({ mySkills: 2, listed: 3, available: 3, incomingOpen: 1, outgoingOpen: 1, installs: 5, mcpUsers: 2 });
	});

	it("filterAvailable matches every term across id, description and author", () => {
		const skills = snapshot().available_skills;
		expect(filterAvailable(skills, "").map((s) => s.id)).toEqual(["@bo/review", "@cy/onboarding", "@cy/style-guide"]);
		expect(filterAvailable(skills, "CY guide").map((s) => s.id)).toEqual(["@cy/style-guide"]);
		expect(filterAvailable(skills, "Bo review").map((s) => s.id)).toEqual(["@bo/review"]);
		expect(filterAvailable(skills, "zzz")).toEqual([]);
	});

	it("listBadge: default / hidden / added / none", () => {
		expect(listBadge({ listed: true, listed_by_default: true })).toBe("default");
		expect(listBadge({ listed: false, listed_by_default: true })).toBe("hidden");
		expect(listBadge({ listed: true, listed_by_default: false })).toBe("added");
		expect(listBadge({ listed: false, listed_by_default: false })).toBeNull();
	});

	it("openTransferFor finds open outgoing transfers only", () => {
		expect(openTransferFor(snapshot(), "@ana/notes")?.id).toBe("t-out");
		expect(openTransferFor(snapshot(), "@ana/deploy")).toBeUndefined();
		const closed = snapshot();
		closed.transfers.outgoing[0]!.status = "declined";
		expect(openTransferFor(closed, "@ana/notes")).toBeUndefined();
	});
});
