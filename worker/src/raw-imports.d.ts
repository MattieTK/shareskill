// Vite `?raw` imports (file contents as a string), e.g. the control panel
// HTML in src/mcp/resources/control-panel.ts. Global declaration file: keep
// it free of top-level imports.

declare module "*?raw" {
	const content: string;
	export default content;
}
