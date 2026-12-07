# @shareskill/panel

The shareskill **control panel**: an MCP Apps View (docs/SPEC.md §14) that
hosts such as claude.ai, Claude Desktop, ChatGPT and VS Code render inline
when the model calls `open_control_panel`. Terminal clients don't render it;
there the tools stay the interface.

```
control-panel.html   Vite entry → dist/control-panel.html (one self-contained file)
src/main.tsx         bootstrap: ext-apps `App`, host theme, first snapshot
src/controller.ts    side effects (tool calls, confirmations) behind a tiny `Bridge`
src/state.ts         reducer + selectors (pure, unit-tested)
src/result.ts        tool result → ok | confirmation | cancelled | error
src/view.tsx         Preact UI (My skills / My skill list / Transfers)
src/styles.css       host style variables with light/dark fallbacks
test/                vitest: reducer, result parsing, controller with a fake host
```

## Where it runs

- In MCP Apps hosts (claude.ai, Claude Desktop, ChatGPT, VS Code, …) via
  `open_control_panel` → `ui://shareskill/control-panel`.
- On the Worker's own **Account** page (`/account`, docs/SPEC.md §15), which is
  a minimal MCP Apps host: the same `dist/control-panel.html`, unchanged, in a
  `sandbox="allow-scripts"` srcdoc iframe, with a small postMessage bridge that
  forwards tool calls to `POST /account/tools/call` and opens confirmation
  pages in a new tab. See "Home, Account and the embedded control panel" in
  [`worker/README.md`](../worker/README.md). The View needs nothing special for
  it: it only uses `ui/initialize`, `tools/call`, `ui/open-link` and size
  notifications, which that bridge implements.

## Build and how the Worker gets it

`pnpm --filter @shareskill/panel build` writes **`dist/control-panel.html`**:
all JS and CSS inlined (`vite-plugin-singlefile`), no fonts, no external
requests. The Worker imports that file as a string
(`worker/src/mcp/resources/control-panel.ts`, `?raw`) and serves it as
`ui://shareskill/control-panel` with mimeType `text/html;profile=mcp-app` and
a CSP allowing no external domains.

`dist/` is not committed. It is built first by:
- the Worker's `dev`, `build`, `deploy` and `test` scripts
  (`pnpm --filter @shareskill/panel build && …`), so `pnpm -r test` and
  `cf build` always embed the current View;
- the root `pnpm build` (panel → worker → cli).

If the file is missing, the Worker build and tests fail with an unresolved
import instead of shipping a broken panel. While editing the View, run
`pnpm --filter @shareskill/panel dev` (rebuild on change) next to `pnpm dev` in
`worker/`.

Size: about 280 KB raw, **~76 KB gzipped** (Preact + the ext-apps `App`, which
brings zod and the MCP protocol core; target < 150 KB).

## Decisions

- **Stack:** Preact (JSX, ~4 KB) and `@modelcontextprotocol/ext-apps` 2.0.4
  (`App`, `applyDocumentTheme`, `applyHostStyleVariables`). No React.
- **Data:** the `open_control_panel` result (pushed by the host via
  `ontoolresult`) is used when it arrives; otherwise the View calls
  `panel_snapshot`. After every successful write it reloads the snapshot
  instead of patching state locally, so all sections stay consistent.
- **Writes** call the normal tools only: `share_skill`, `unshare_skill`,
  `transfer_skill`, `respond_to_transfer`, `delete_skill`, `set_skill_listed`.
  There are no panel-only write paths; the server treats these calls exactly
  like the model's.
- **Confirmations:** when a result has `confirmation_required`, the row shows
  the server's message, **Open confirmation page** (`app.openLink`, http(s)
  URLs only; if the host refuses, the URL is shown as text to copy) and
  **I've confirmed**, which re-calls the same tool with `confirmation_id`. If
  the server answers "not confirmed yet" (`confirmation_required` error) the box
  stays open with that note; expired/used confirmations end the flow with the
  server's error. If the host supports elicitation, the server may ask there
  instead, and a decline comes back as `{cancelled}` (shown as a notice).
- **Safety:** every untrusted string (names, descriptions, emails, server
  messages) is a JSX text child, so Preact escapes it; nothing uses innerHTML.
  Delete says installed copies are not removed; transfer says the recipient must
  accept.
- **Theming:** CSS reads the host's MCP Apps style variables
  (`--color-background-primary`, `--color-text-secondary`, `--font-sans`, …)
  with fallbacks matching the Worker's own pages (`worker/src/web/html.ts`);
  dark mode follows the host's `data-theme`, else `prefers-color-scheme`. Host
  font CSS is not applied (it may `@import` from the network).
- **Skill list order:** shared-with-you first, then by name, stable across
  toggles. The server caps the list at 200 (`truncated`), keeping skills
  shared with you and ones you added first.

## Testing

`pnpm --filter @shareskill/panel test` runs the unit tests. The Worker tests
(`worker/test/panel.test.ts`) cover `panel_snapshot` / `open_control_panel`
and the resource. For a manual integration check, render it in the ext-apps
[`examples/basic-host`](https://github.com/modelcontextprotocol/ext-apps/tree/main/examples/basic-host)
against `cf dev` (dev auth); basic-host has no OAuth, so give its MCP client
transport an `Authorization: Bearer <token>` header (`requestInit.headers`).
