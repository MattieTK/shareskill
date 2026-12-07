import type { Ctx } from "./context.ts";

/**
 * Human output by default; `--json` prints exactly one JSON document on stdout
 * (progress goes to stderr so stdout stays parseable).
 */
export class Output {
  readonly ctx: Ctx;
  readonly json: boolean;

  constructor(ctx: Ctx, json: boolean) {
    this.ctx = ctx;
    this.json = json;
  }

  /** A line of human output (suppressed in JSON mode). */
  line(text = ""): void {
    if (!this.json) this.ctx.stdout(`${text}\n`);
  }

  /** Progress/status: stdout for humans, stderr in JSON mode. */
  progress(text: string): void {
    if (this.json) this.ctx.stderr(`${text}\n`);
    else this.ctx.stdout(`${text}\n`);
  }

  warn(text: string): void {
    this.ctx.stderr(`warning: ${text}\n`);
  }

  /** The command's JSON result (JSON mode only). */
  data(value: unknown): void {
    if (this.json) this.ctx.stdout(`${JSON.stringify(value, null, 2)}\n`);
  }
}

export function table(rows: string[][], indent = ""): string {
  if (rows.length === 0) return "";
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows
    .map((row) => indent + row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  ").trimEnd())
    .join("\n");
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}
