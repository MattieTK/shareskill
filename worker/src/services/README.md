# Services

The domain logic of shareskill lives here, once, and is shared by the MCP tools
(`src/mcp/tools/*.ts`) and the REST routes (`src/api/routes/*.ts`). Tools and
routes stay thin: parse input, call a service, format the output.

## Convention

A service is a plain exported async function:

```ts
export async function shareSkill(ctx: AppContext, input: ShareSkillInput): Promise<ShareSkillResult>
```

- `ctx` is the `AppContext` from `src/context.ts`: `{ env, user, db }`. `user`
  is the authenticated caller; never take a user id from `input` for
  authorization decisions.
- `input` is already shape-validated by the caller (zod schemas from
  `@shareskill/core/api` where they exist), but the service enforces every
  rule itself: visibility (`VISIBLE_TO_VIEWER` in `src/db.ts`), ownership,
  COMPANY_DOMAINS, rate limits.
- Return plain JSON-serializable data (snake_case keys, matching the REST
  wire format), so a route can `c.json(result)` and a tool can return it as
  structured content.
- Fail by throwing `AppError` (`src/errors.ts`), e.g.
  `throw errors.notFound("No such skill")`. Callers map it to
  `{error: {code, message, details?}}` + HTTP status, or to an MCP `isError`
  result. Report "not found" rather than "forbidden" for skills the viewer
  cannot see, so existence does not leak.
- Every state change writes an audit row: `audit(ctx, "skill.shared", {...})`,
  or `auditStatement(...)` inside the same `batch(...)` as the change so both
  commit atomically.
- Confirmation-gated actions (company visibility, delete, transfer, publishing
  past acknowledged secret findings) take an optional `confirmation_id`; the
  MCP layer can try elicitation first (`ctx.confirm()` in a tool) and fall
  back to the confirmation URL flow. With 2026-07-28 clients the tool call is
  re-run from the top after the user answers, so ask before any side effect
  that must not repeat.
- No `Request`/`Response`, Hono or MCP types in here. That keeps services
  callable from tests directly:

```ts
const ctx = createAppContext(env, user);
await expect(getProfile(ctx)).resolves.toMatchObject({ handle: "jane" });
```

One file per area: `skills.ts`, `sharing.ts`, `transfers.ts`, `installs.ts`,
`confirmations.ts`, `invites.ts`, `admin.ts`. `profile.ts` is the example.
`skill-list.ts` (the MCP skill list, usage counting) and `skill-files.ts`
(verified, cached file contents for the MCP Skills extension) were added in
v1.1. `shareskill-skill.ts` (the built-in shareskill skill,
`shareskillSkillMarkdown(origin)`, filled from `skills/shareskill/SKILL.md`)
was added in v1.2. It takes an origin, not an AppContext: the content is the
same for every user.
