import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      // Mirror esbuild's `text` loader for the bundled SKILL.md.
      name: "shareskill-md-text",
      enforce: "pre",
      transform(code, id) {
        if (id.endsWith(".md")) return { code: `export default ${JSON.stringify(code)};`, map: null };
        return null;
      },
    },
  ],
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
  },
});
