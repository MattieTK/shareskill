import { DurableObject } from "cloudflare:workers";

/**
 * Former home of the MCP server (McpAgent, one Durable Object per MCP
 * session). Since v1.1 /mcp is served statelessly by src/mcp/server.ts and
 * nothing routes here any more.
 *
 * The class stays exported, with the MCP_OBJECT binding and the
 * `SkillshareMcp` export in cloudflare.config.ts unchanged, because deleting a
 * Durable Object class needs its own migration (a `deleted_classes` step).
 * That is a follow-up; see README.md "Durable Object".
 *
 * `SkillshareMcp` is a legacy name from before the skillshare → shareskill
 * rename. It is deliberately not renamed: renaming a deployed Durable Object
 * class also needs a migration (`renamed_classes`), so it waits for the same
 * follow-up that deletes the class.
 */
export class SkillshareMcp extends DurableObject<Env> {
	override async fetch(): Promise<Response> {
		return new Response("Gone: the MCP server no longer uses Durable Object sessions.", { status: 410 });
	}
}
