import type { PanelSnapshot, ToolResultLike } from "../src/types.ts";

export function snapshot(overrides: Partial<PanelSnapshot> = {}): PanelSnapshot {
	return {
		me: { email: "ana@example.com", handle: "ana", display_name: "Ana", is_admin: false, counts: { skills_owned: 2, shared_with_me: 1, company_skills: 2, installs: 0 } },
		my_skills: [
			{
				id: "@ana/deploy",
				name: "deploy",
				description: "Deploy checklist",
				visibility: "people",
				grants: [
					{ email: "bo@example.com", signed_up: true },
					{ email: "new@example.com", signed_up: false },
				],
				latest_version: 3,
				updated_at: "2026-12-01T10:00:00.000Z",
				installs: 4,
				mcp_users: 2,
				listed: true,
			},
			{
				id: "@ana/notes",
				name: "notes",
				description: "",
				visibility: "private",
				grants: [],
				latest_version: 1,
				updated_at: "2026-12-02T10:00:00.000Z",
				installs: 1,
				mcp_users: 0,
				listed: false,
			},
		],
		available_skills: [
			{
				id: "@bo/review",
				name: "review",
				description: "Code review helper",
				author: { handle: "bo", display_name: "Bo" },
				access: "shared_with_you",
				latest_version: 2,
				listed: true,
				listed_by_default: true,
			},
			{
				id: "@cy/style-guide",
				name: "style-guide",
				description: "House writing style",
				author: { handle: "cy", display_name: null },
				access: "company",
				latest_version: 1,
				listed: true,
				listed_by_default: false,
			},
			{
				id: "@cy/onboarding",
				name: "onboarding",
				description: "First week",
				author: { handle: "cy", display_name: null },
				access: "company",
				latest_version: 1,
				listed: false,
				listed_by_default: false,
			},
		],
		truncated: false,
		transfers: {
			incoming: [
				{
					id: "t-in",
					skill_id: "@dee/infra",
					from: { handle: "dee", email: "dee@example.com", display_name: null },
					to_email: "ana@example.com",
					status: "awaiting_recipient",
					direction: "incoming",
					created_at: "2026-12-01T00:00:00.000Z",
					updated_at: "2026-12-01T00:00:00.000Z",
					expires_at: "2026-12-08T00:00:00.000Z",
				},
			],
			outgoing: [
				{
					id: "t-out",
					skill_id: "@ana/notes",
					from: { handle: "ana", email: "ana@example.com", display_name: "Ana" },
					to_email: "bo@example.com",
					status: "awaiting_sender",
					direction: "outgoing",
					created_at: "2026-12-01T00:00:00.000Z",
					updated_at: "2026-12-01T00:00:00.000Z",
					expires_at: "2026-12-08T00:00:00.000Z",
				},
			],
		},
		limits: { available_skills_cap: 200, invites_per_sender_per_day: 50, transfer_ttl_days: 7, confirmation_ttl_minutes: 15 },
		generated_at: "2026-12-07T00:00:00.000Z",
		...overrides,
	};
}

export function okResult(body: Record<string, unknown>): ToolResultLike {
	return { structuredContent: body, content: [{ type: "text", text: JSON.stringify(body) }] };
}

export function errorResult(code: string, message: string): ToolResultLike {
	return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }] };
}

export const CONFIRMATION = {
	confirmation_id: "cid-123",
	url: "https://shareskill.example.com/confirm/tok",
	message: "Delete @ana/deploy from shareskill. Copies already installed on people's machines are not removed.",
};

export function confirmationResult(): ToolResultLike {
	return okResult({ confirmation_required: CONFIRMATION, next_step: "…" });
}
