import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { render } from "preact";
import { Controller, type Bridge } from "./controller.ts";
import { createStore, useStore, type Store } from "./store.ts";
import "./styles.css";
import type { ToolResultLike } from "./types.ts";
import { PanelView } from "./view.tsx";

/**
 * Entry point of the View (docs/SPEC.md §14.2). Talks to the host only through
 * the ext-apps `App` (postMessage): it reads the `open_control_panel` result,
 * calls `panel_snapshot` and the normal write tools via `callServerTool`, and
 * opens confirmation pages with `openLink`. No network access of its own.
 */

const CONNECT_TIMEOUT_MS = 15_000;

function applyHostContext(context: McpUiHostContext | undefined): void {
	if (!context) return;
	if (context.theme) applyDocumentTheme(context.theme);
	if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

function Root({ store, ctl }: { store: Store; ctl: Controller }) {
	const state = useStore(store);
	return <PanelView state={state} ctl={ctl} />;
}

async function main(): Promise<void> {
	const store = createStore();
	const app = new App({ name: "skillshare-control-panel", version: "1.0.0" }, {}, { autoResize: true });
	const bridge: Bridge = {
		callTool: (call) => app.callServerTool({ name: call.name, arguments: call.arguments }) as Promise<ToolResultLike>,
		async openLink(url) {
			const result = await app.openLink({ url });
			return !result.isError;
		},
	};
	const ctl = new Controller(bridge, (action) => store.dispatch(action), () => store.getState());

	// Register before connecting so the initial notifications aren't missed.
	app.ontoolresult = (result) => {
		if (!result.isError) ctl.acceptSnapshot(result.structuredContent);
	};
	app.onhostcontextchanged = (context) => applyHostContext(context);
	app.onteardown = async () => ({});

	const root = document.getElementById("app");
	if (!root) return;
	render(<Root store={store} ctl={ctl} />, root);

	const timeout = setTimeout(() => {
		if (!store.getState().snapshot) store.dispatch({ type: "snapshot/failed", message: "Couldn't connect to the chat app hosting this panel." });
	}, CONNECT_TIMEOUT_MS);
	try {
		await app.connect();
	} catch (error) {
		clearTimeout(timeout);
		store.dispatch({ type: "snapshot/failed", message: error instanceof Error ? error.message : "Couldn't connect to the host." });
		return;
	}
	clearTimeout(timeout);
	applyHostContext(app.getHostContext());
	// open_control_panel's result usually arrives right after the handshake; otherwise fetch it.
	if (!store.getState().snapshot) await ctl.refresh();
}

void main();
