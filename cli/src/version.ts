declare const __SKILLSHARE_VERSION__: string | undefined;

/** Injected by the esbuild bundle; "dev" when running from source. */
export const VERSION: string = typeof __SKILLSHARE_VERSION__ === "string" ? __SKILLSHARE_VERSION__ : "0.0.0-dev";
