/** Process exit codes. Agents can branch on these (also reported as `exit_code` in `--json` errors). */
export const EXIT = {
  OK: 0,
  /** Generic failure. */
  ERROR: 1,
  /** Bad arguments / unknown command. */
  USAGE: 2,
  /** A browser confirmation is still pending (timed out waiting, or `--no-wait`). Re-run with `--confirmation=<id>`. */
  CONFIRMATION_PENDING: 3,
  /** Not logged in, or the session expired. Run `shareskill login`. */
  AUTH: 4,
  /** Publish blocked: validation errors or unacknowledged secret findings. */
  BLOCKED: 5,
  /** Install target is occupied by something shareskill does not own (or by another skill). */
  CONFLICT: 6,
  /** Server unreachable / network error. */
  NETWORK: 7,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** An error with a user-facing message, a suggested next step and an exit code. */
export class CliError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  readonly exitCode: ExitCode;
  readonly details: unknown;

  constructor(code: string, message: string, opts: { hint?: string; exitCode?: ExitCode; details?: unknown } = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.hint = opts.hint;
    this.exitCode = opts.exitCode ?? EXIT.ERROR;
    this.details = opts.details;
  }
}

export function usageError(message: string, hint?: string): CliError {
  return new CliError("usage", message, { exitCode: EXIT.USAGE, hint: hint ?? "Run `shareskill --help` for usage." });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
