import { type Cancelled, type ConfirmationRequired, ConfirmationStatusResponseSchema, isCancelled, isConfirmationRequired } from "@shareskill/core/api";
import type { Api } from "./api.ts";
import { CliError, EXIT } from "./errors.ts";
import type { Output } from "./output.ts";

export interface ConfirmationOptions {
  /** Don't wait: exit with EXIT.CONFIRMATION_PENDING right after printing the URL. */
  noWait?: boolean;
  /** Resume with a confirmation that was already approved in the browser. */
  confirmationId?: string;
  /** Don't try to open a browser. */
  noBrowser?: boolean;
}

function cancelledError(message: string): CliError {
  return new CliError("confirmation_cancelled", message || "The confirmation was cancelled; nothing was changed.");
}

/**
 * Runs `call`; if the server answers `{confirmation_required}` (HTTP 202), shows
 * the URL, opens the browser (best effort), polls `GET /confirmations/:id`
 * every 2s for up to 10 minutes and re-runs `call` with the `confirmation_id`.
 * A `{cancelled: true}` answer (the confirmation was cancelled in the browser)
 * fails with `confirmation_cancelled`; nothing was changed.
 */
export async function withConfirmation<T extends object>(
  api: Api,
  out: Output,
  opts: ConfirmationOptions,
  call: (confirmationId: string | undefined) => Promise<T | ConfirmationRequired | Cancelled>,
): Promise<Exclude<T, ConfirmationRequired | Cancelled>> {
  let response = await call(opts.confirmationId);
  for (let round = 0; round < 3; round++) {
    if (isCancelled(response)) throw cancelledError(response.message);
    if (!isConfirmationRequired(response)) return response as Exclude<T, ConfirmationRequired | Cancelled>;
    const { confirmation_id: id, message } = response.confirmation_required;
    const url = api.absolute(response.confirmation_required.url);
    const resume = { confirmation_id: id, url };
    if (opts.noWait) {
      throw new CliError("confirmation_required", message, {
        exitCode: EXIT.CONFIRMATION_PENDING,
        details: resume,
        hint: `Ask the user to open ${url} and confirm, then re-run the same command with --confirmation=${id}.`,
      });
    }
    out.progress(`Confirmation needed: ${message}`);
    out.progress(`Open this URL to confirm: ${url}`);
    const opened = opts.noBrowser ? false : await api.ctx.openBrowser(url);
    out.progress(opened ? "Opened your browser. Waiting for confirmation (Ctrl-C to stop)…" : "Waiting for confirmation (Ctrl-C to stop)…");
    await waitForConfirmation(api, id, url);
    out.progress("Confirmed.");
    response = await call(id);
  }
  throw new CliError("confirmation_loop", "The server kept asking for confirmation.", { hint: "Try again, or confirm on the web page." });
}

async function waitForConfirmation(api: Api, id: string, url: string): Promise<void> {
  const { ctx } = api;
  const deadline = ctx.now() + ctx.confirmationTimeoutMs;
  for (;;) {
    let status: string;
    try {
      const res = await api.request("GET", `/confirmations/${encodeURIComponent(id)}`, { schema: ConfirmationStatusResponseSchema });
      status = res.status;
    } catch (error) {
      // A transient network blip shouldn't lose a 10-minute wait.
      if (error instanceof CliError && error.exitCode === EXIT.NETWORK && ctx.now() < deadline) {
        await ctx.sleep(ctx.confirmationPollMs);
        continue;
      }
      throw error;
    }
    if (status === "confirmed" || status === "used") return;
    if (status === "cancelled") throw cancelledError("The confirmation was cancelled; nothing was changed.");
    if (status === "expired") throw new CliError("confirmation_expired", "The confirmation expired; nothing was changed.", { hint: "Run the command again." });
    if (ctx.now() >= deadline) {
      throw new CliError("confirmation_pending", "Still waiting for confirmation; giving up for now.", {
        exitCode: EXIT.CONFIRMATION_PENDING,
        details: { confirmation_id: id, url },
        hint: `Confirm at ${url}, then re-run the same command with --confirmation=${id}.`,
      });
    }
    await ctx.sleep(ctx.confirmationPollMs);
  }
}
