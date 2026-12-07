import { describe, expect, it } from "vitest";
import { Controller, isWebUrl, type Bridge } from "../src/controller.ts";
import { createStore } from "../src/store.ts";
import type { ToolCall, ToolResultLike } from "../src/types.ts";
import { CONFIRMATION, confirmationResult, errorResult, okResult, snapshot } from "./fixtures.ts";

/** A fake host: answers tool calls from a script and records them. */
function harness(answer: (call: ToolCall, index: number) => ToolResultLike | Promise<ToolResultLike>) {
	const calls: ToolCall[] = [];
	const opened: string[] = [];
	const bridge: Bridge = {
		async callTool(call) {
			calls.push(call);
			return answer(call, calls.length - 1);
		},
		async openLink(url) {
			opened.push(url);
			return true;
		},
	};
	const store = createStore();
	const ctl = new Controller(bridge, (action) => store.dispatch(action), () => store.getState());
	return { calls, opened, store, ctl };
}

describe("Controller", () => {
	it("refresh loads panel_snapshot", async () => {
		const { ctl, store, calls } = harness(() => okResult(snapshot() as unknown as Record<string, unknown>));
		await ctl.refresh();
		expect(calls).toEqual([{ name: "panel_snapshot", arguments: {} }]);
		expect(store.getState().phase).toBe("ready");
	});

	it("refresh failure shows the server's error message", async () => {
		const { ctl, store } = harness(() => errorResult("unauthorized", "Sign in again"));
		await ctl.refresh();
		expect(store.getState()).toMatchObject({ phase: "error", loadError: "Sign in again" });
	});

	it("a bridge exception becomes an error, not a crash", async () => {
		const { ctl, store } = harness(() => {
			throw new Error("host went away");
		});
		const outcome = await ctl.run("k", { name: "unshare_skill", arguments: { id: "@a/b", emails: ["x@example.com"] } });
		expect(outcome).toMatchObject({ kind: "error", message: "host went away" });
		expect(store.getState().ops.k).toMatchObject({ status: "error", message: "host went away" });
	});

	it("successful writes reload the snapshot", async () => {
		const { ctl, calls } = harness((call) =>
			call.name === "panel_snapshot" ? okResult(snapshot() as unknown as Record<string, unknown>) : okResult({ effect: "ok" }),
		);
		await ctl.run("k", { name: "share_skill", arguments: { id: "@ana/deploy", emails: ["x@example.com"] } });
		expect(calls.map((c) => c.name)).toEqual(["share_skill", "panel_snapshot"]);
	});

	it("confirmation: opens the URL via the host, then re-calls with confirmation_id", async () => {
		const { ctl, store, calls, opened } = harness((call, index) => {
			if (call.name === "panel_snapshot") return okResult(snapshot() as unknown as Record<string, unknown>);
			if (index === 0) return confirmationResult();
			return okResult({ deleted: true, message: "Deleted. Copies already installed on people's machines are not removed." });
		});
		const key = "delete:@ana/deploy";
		const first = await ctl.run(key, { name: "delete_skill", arguments: { id: "@ana/deploy" } });
		expect(first.kind).toBe("confirmation");
		expect(store.getState().ops[key]?.status).toBe("confirm");
		// No refresh while waiting for the confirmation.
		expect(calls).toHaveLength(1);

		expect(await ctl.openConfirmation(key)).toBe(true);
		expect(opened).toEqual([CONFIRMATION.url]);

		await ctl.confirm(key);
		expect(calls[1]).toEqual({ name: "delete_skill", arguments: { id: "@ana/deploy", confirmation_id: "cid-123" } });
		expect(store.getState().ops[key]).toMatchObject({ status: "success" });
		expect(store.getState().ops[key]?.message).toContain("not removed");
		expect(calls[2]?.name).toBe("panel_snapshot");
	});

	it("re-calling before confirming keeps the confirmation open", async () => {
		const { ctl, store } = harness((_call, index) =>
			index === 0 ? confirmationResult() : errorResult("confirmation_required", "Not confirmed yet: open the confirmation URL first."),
		);
		await ctl.run("k", { name: "share_skill", arguments: { id: "@ana/deploy", visibility: "company" } });
		await ctl.confirm("k");
		expect(store.getState().ops.k).toMatchObject({ status: "confirm", confirmationNote: expect.stringContaining("Not confirmed yet") });
	});

	it("never opens non-http(s) confirmation URLs", async () => {
		const { ctl, opened } = harness(() => okResult({ confirmation_required: { ...CONFIRMATION, url: "javascript:alert(1)" } }));
		await ctl.run("k", { name: "delete_skill", arguments: { id: "@ana/deploy" } });
		expect(await ctl.openConfirmation("k")).toBe(false);
		expect(opened).toEqual([]);
		expect(isWebUrl("https://ok.example.com/confirm/x")).toBe(true);
		expect(isWebUrl("data:text/html,hi")).toBe(false);
	});

	it("ignores a second run on the same key while the first is running", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { ctl, calls } = harness(async (call) => {
			if (call.name !== "panel_snapshot") await gate;
			return okResult(call.name === "panel_snapshot" ? (snapshot() as unknown as Record<string, unknown>) : { message: "ok" });
		});
		const first = ctl.run("k", { name: "set_skill_listed", arguments: { id: "@bo/review", listed: false } });
		const second = await ctl.run("k", { name: "set_skill_listed", arguments: { id: "@bo/review", listed: true } });
		expect(second).toMatchObject({ kind: "error", code: "busy" });
		release();
		await first;
		expect(calls.filter((c) => c.name === "set_skill_listed")).toHaveLength(1);
	});

	it("a pushed snapshot (open_control_panel result) wins over an in-flight refresh", async () => {
		let release!: (r: ToolResultLike) => void;
		const pending = new Promise<ToolResultLike>((resolve) => (release = resolve));
		const { ctl, store } = harness(() => pending);
		const refreshing = ctl.refresh();
		const pushed = snapshot({ generated_at: "pushed" });
		expect(ctl.acceptSnapshot(pushed)).toBe(true);
		release(okResult(snapshot({ generated_at: "stale" }) as unknown as Record<string, unknown>));
		await refreshing;
		expect(store.getState().snapshot?.generated_at).toBe("pushed");
	});
});
