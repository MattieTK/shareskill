import {
  DeleteSkillResponseSchema,
  ListTransfersResponseSchema,
  RespondTransferResponseSchema,
  ShareResponseSchema,
  SkillStatsListResponseSchema,
  SkillStatsResponseSchema,
  type SkillStats,
  type Transfer,
  TransferResponseSchema,
  UnshareResponseSchema,
  VisibilitySchema,
} from "@skillshare/core/api";
import { skillPath } from "../api.ts";
import { withConfirmation } from "../confirm.ts";
import { usageError } from "../errors.ts";
import { table } from "../output.ts";
import { api, type Cmd, confirmationOptions, list, skillIdArg, str } from "./common.ts";

const emails = (c: Cmd) => list(c.values, "email").flatMap((e) => e.split(",")).map((e) => e.trim()).filter(Boolean);

export async function share(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const visibilityArg = str(c.values, "visibility");
  const visibility = visibilityArg === undefined ? undefined : VisibilitySchema.safeParse(visibilityArg);
  if (visibility && !visibility.success) throw usageError("--visibility must be private, people or company.");
  const to = emails(c);
  if (to.length === 0 && !visibility) throw usageError("Nothing to do.", "Pass --email <address> (repeatable) and/or --visibility private|people|company.");
  const client = await api(c);
  const res = await withConfirmation(client, c.out, confirmationOptions(c), (confirmation_id) =>
    client.request("POST", `/skills/${skillPath(id)}/share`, {
      body: { ...(to.length ? { emails: to } : {}), ...(visibility?.success ? { visibility: visibility.data } : {}), ...(confirmation_id ? { confirmation_id } : {}) },
      schema: ShareResponseSchema,
    }),
  );
  c.out.line(`${res.skill.id} is now ${res.skill.visibility}.`);
  if (res.effect) c.out.line(res.effect);
  else if (res.grants.length) c.out.line(`Shared with: ${res.grants.join(", ")}`);
  if (res.invited.length) c.out.line(`Invite emails sent to: ${res.invited.join(", ")}`);
  const notInvited = Object.entries(res.invite_status ?? {}).filter(([, s]) => s !== "sent" && s !== "already_member");
  for (const [email, s] of notInvited) c.out.warn(`no invite email sent to ${email} (${s.replaceAll("_", " ")}); they can still see it once they sign in.`);
  if (res.skill.visibility === "private" && res.grants.length) c.out.line("Note: grants only apply while visibility is `people`.");
  c.out.data(res);
}

export async function unshare(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const from = emails(c);
  if (from.length === 0) throw usageError("Pass --email <address> (repeatable).");
  const res = await (await api(c)).request("POST", `/skills/${skillPath(id)}/unshare`, { body: { emails: from }, schema: UnshareResponseSchema });
  c.out.line(`Removed ${from.join(", ")} from ${res.skill.id}.${res.grants.length ? ` Still shared with: ${res.grants.join(", ")}` : ""}`);
  c.out.data(res);
}

export async function transfer(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const to = str(c.values, "to");
  if (!to) throw usageError("Pass --to <email> (the new owner).");
  const client = await api(c);
  const res = await withConfirmation(client, c.out, confirmationOptions(c), (confirmation_id) =>
    client.request("POST", `/skills/${skillPath(id)}/transfer`, { body: { to_email: to, ...(confirmation_id ? { confirmation_id } : {}) }, schema: TransferResponseSchema }),
  );
  c.out.line(res.message ?? `Transfer of ${res.transfer.skill_id} to ${res.transfer.to_email}: ${res.transfer.status}.`);
  if (res.transfer.status === "awaiting_recipient") c.out.line(`${res.transfer.to_email} has to accept it: \`skillshare accept ${res.transfer.id}\`.`);
  c.out.data(res);
}

function transferRow(t: Transfer): string[] {
  return [t.id, t.direction === "incoming" ? `from ${t.from.email}` : `to ${t.to_email}`, t.skill_id, t.status, t.expires_at.slice(0, 10)];
}

export async function transfers(c: Cmd): Promise<void> {
  const res = await (await api(c)).request("GET", "/transfers", { schema: ListTransfersResponseSchema });
  c.out.data(res);
  if (res.transfers.length === 0) return c.out.line("No transfers.");
  c.out.line(table([["ID", "WHO", "SKILL", "STATUS", "EXPIRES"], ...res.transfers.map(transferRow)]));
  if (res.transfers.some((t) => t.direction === "incoming" && t.status === "awaiting_recipient")) {
    c.out.line();
    c.out.line("Respond with `skillshare accept <id>` or `skillshare decline <id>`.");
  }
}

export function respond(accept: boolean) {
  return async (c: Cmd): Promise<void> => {
    const transferId = c.positionals[0];
    if (!transferId) throw usageError(`Usage: skillshare ${accept ? "accept" : "decline"} <transfer-id>`, "`skillshare transfers` lists them.");
    const res = await (await api(c)).request("POST", `/transfers/${encodeURIComponent(transferId)}`, { body: { accept }, schema: RespondTransferResponseSchema });
    c.out.line(accept ? `Accepted: you now own ${res.transfer.skill_id}.` : `Declined the transfer of ${res.transfer.skill_id}.`);
    c.out.data(res);
  };
}

export async function deleteSkill(c: Cmd): Promise<void> {
  const id = skillIdArg(c);
  const client = await api(c);
  c.out.progress(`Deleting ${id.id} from skillshare. Copies already installed on people's machines are NOT removed.`);
  const res = await withConfirmation(client, c.out, confirmationOptions(c), (confirmation_id) =>
    client.request("DELETE", `/skills/${skillPath(id)}`, { body: confirmation_id ? { confirmation_id } : {}, schema: DeleteSkillResponseSchema }),
  );
  c.out.line(res.message);
  c.out.data(res);
}

function printStats(c: Cmd, s: SkillStats): void {
  c.out.line(`${s.id}: ${s.total_installs} install${s.total_installs === 1 ? "" : "s"}`);
  if (s.by_version.length) c.out.line(`  by version: ${s.by_version.map((v) => `v${v.version}=${v.installs}`).join("  ")}`);
  if (s.by_client.length) c.out.line(`  by client:  ${s.by_client.map((v) => `${v.client}=${v.installs}`).join("  ")}`);
  if (s.mcp_users) c.out.line(`  used over MCP by ${s.mcp_users} colleague${s.mcp_users === 1 ? "" : "s"}`);
}

export async function stats(c: Cmd): Promise<void> {
  const client = await api(c);
  if (c.positionals[0]) {
    const id = skillIdArg(c);
    const s = await client.request("GET", `/skills/${skillPath(id)}/stats`, { schema: SkillStatsResponseSchema });
    printStats(c, s);
    c.out.data(s);
    return;
  }
  // No id: stats for every skill you own, in one request.
  const { skills } = await client.request("GET", "/stats", { schema: SkillStatsListResponseSchema });
  const all: SkillStats[] = [...skills];
  all.sort((a, b) => b.total_installs - a.total_installs || a.id.localeCompare(b.id));
  c.out.data({ skills: all });
  if (all.length === 0) return c.out.line("You don't own any skills yet. Publish one with `skillshare publish <dir>`.");
  for (const s of all) printStats(c, s);
}
