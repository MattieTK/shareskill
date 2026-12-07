import { asSnapshot, classifyResult, errorOutcome, withConfirmation, type Outcome } from "./result.ts";
import type { Action, PanelState, Tab } from "./state.ts";
import type { ToolCall, ToolResultLike } from "./types.ts";

/**
 * Side effects of the View, written against a tiny `Bridge` so they can be
 * tested without a host. In the real View the bridge is the ext-apps `App`.
 */
export interface Bridge {
	callTool(call: ToolCall): Promise<ToolResultLike>;
	/** Opens a URL through the host (`ui/open-link`); resolves false if the host refused. */
	openLink(url: string): Promise<boolean>;
}

export const SNAPSHOT_TOOL = "panel_snapshot";

/** Only http(s) URLs are handed to the host to open. */
export function isWebUrl(url: string): boolean {
	try {
		const { protocol } = new URL(url);
		return protocol === "https:" || protocol === "http:";
	} catch {
		return false;
	}
}

export class Controller {
	private refreshSeq = 0;

	constructor(
		private readonly bridge: Bridge,
		private readonly dispatch: (action: Action) => void,
		private readonly getState: () => PanelState,
	) {}

	/** Loads (or reloads) the snapshot. Out-of-order replies are dropped. */
	async refresh(): Promise<void> {
		const seq = ++this.refreshSeq;
		this.dispatch({ type: "snapshot/refreshing" });
		let outcome: Outcome;
		try {
			outcome = classifyResult({ name: SNAPSHOT_TOOL, arguments: {} }, await this.bridge.callTool({ name: SNAPSHOT_TOOL, arguments: {} }));
		} catch (error) {
			outcome = errorOutcome(error);
		}
		if (seq !== this.refreshSeq) return;
		if (outcome.kind === "ok") {
			const snapshot = asSnapshot(outcome.data);
			if (snapshot) this.dispatch({ type: "snapshot/loaded", snapshot });
			else this.dispatch({ type: "snapshot/failed", message: "The server returned an unexpected snapshot." });
		} else {
			this.dispatch({ type: "snapshot/failed", message: outcome.kind === "error" ? outcome.message : "Could not load the panel." });
		}
	}

	/** A snapshot pushed by the host (the `open_control_panel` result). */
	acceptSnapshot(value: unknown): boolean {
		const snapshot = asSnapshot(value);
		if (!snapshot) return false;
		this.refreshSeq++;
		this.dispatch({ type: "snapshot/loaded", snapshot });
		return true;
	}

	/** Runs a write. On success the snapshot is reloaded so every section stays consistent. */
	async run(key: string, call: ToolCall): Promise<Outcome> {
		if (this.getState().ops[key]?.status === "running") return { kind: "error", code: "busy", message: "Still working on the previous change." };
		this.dispatch({ type: "op/start", key, call });
		return this.execute(key, call);
	}

	/** "I've confirmed": re-calls the original tool with the confirmation_id. */
	async confirm(key: string): Promise<Outcome | undefined> {
		const op = this.getState().ops[key];
		if (!op?.confirmation || op.status === "running") return undefined;
		this.dispatch({ type: "op/start", key, call: op.call, retryingConfirmation: true });
		return this.execute(key, withConfirmation(op.call, op.confirmation));
	}

	/** "Open confirmation page": the host opens it in the user's browser. */
	async openConfirmation(key: string): Promise<boolean> {
		const op = this.getState().ops[key];
		if (!op?.confirmation || !isWebUrl(op.confirmation.url)) return false;
		this.dispatch({ type: "op/opened", key });
		try {
			return await this.bridge.openLink(op.confirmation.url);
		} catch {
			return false;
		}
	}

	setTab(tab: Tab): void {
		this.dispatch({ type: "tab", tab });
	}

	setFilter(filter: string): void {
		this.dispatch({ type: "filter", filter });
	}

	dismiss(key: string): void {
		this.dispatch({ type: "op/dismiss", key });
	}

	private async execute(key: string, call: ToolCall): Promise<Outcome> {
		let outcome: Outcome;
		try {
			outcome = classifyResult(call, await this.bridge.callTool(call));
		} catch (error) {
			outcome = errorOutcome(error);
		}
		this.dispatch({ type: "op/result", key, outcome });
		if (outcome.kind === "ok") await this.refresh();
		return outcome;
	}
}
