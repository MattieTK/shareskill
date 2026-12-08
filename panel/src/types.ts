/**
 * The `panel_snapshot` / `open_control_panel` structured result
 * (docs/SPEC.md §14.1). Mirrors `PanelSnapshot` in
 * worker/src/mcp/tools/panel/snapshot.ts; the worker tests pin the shape.
 */

export type Visibility = "private" | "people" | "company";
export type Access = "owner" | "shared_with_you" | "company";
export type TransferStatus = "awaiting_sender" | "awaiting_recipient" | "accepted" | "declined" | "cancelled" | "expired";

export interface UserRef {
	handle: string;
	email: string;
	display_name: string | null;
}

export interface Me {
	email: string;
	handle: string;
	display_name: string | null;
	is_admin: boolean;
	counts: { skills_owned: number; shared_with_me: number; company_skills?: number; installs: number };
}

export interface Grant {
	email: string;
	/** Whether that address has a shareskill account (people without one were sent an invite). */
	signed_up: boolean;
}

export interface MySkill {
	id: string;
	name: string;
	description: string;
	visibility: Visibility;
	grants: Grant[];
	latest_version: number | null;
	updated_at: string;
	installs: number;
	mcp_users: number;
	listed: boolean;
}

export interface AvailableSkill {
	id: string;
	name: string;
	description: string;
	author: { handle: string; display_name: string | null };
	access: Exclude<Access, "owner">;
	latest_version: number | null;
	listed: boolean;
	listed_by_default: boolean;
	pinned_version?: number | null;
	auto_update?: boolean;
}

export interface Transfer {
	id: string;
	skill_id: string;
	from: UserRef;
	to_email: string;
	status: TransferStatus;
	direction: "incoming" | "outgoing";
	created_at: string;
	updated_at: string;
	expires_at: string;
}

export interface PanelLimits {
	available_skills_cap: number;
	invites_per_sender_per_day: number;
	transfer_ttl_days: number;
	confirmation_ttl_minutes: number;
}

export interface PanelSnapshot {
	me: Me;
	my_skills: MySkill[];
	available_skills: AvailableSkill[];
	truncated: boolean;
	transfers: { incoming: Transfer[]; outgoing: Transfer[] };
	limits: PanelLimits;
	generated_at: string;
}

/** A tool call the View makes through the host (`app.callServerTool`). */
export interface ToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

/** Minimal `CallToolResult` (what the host hands back). */
export interface ToolResultLike {
	isError?: boolean;
	structuredContent?: Record<string, unknown>;
	content?: Array<{ type: string; text?: string } | Record<string, unknown>>;
}

/** `{confirmation_required}` from a governance tool (ConfirmationRequired in @shareskill/core/api). */
export interface PendingConfirmation {
	confirmation_id: string;
	url: string;
	message: string;
}
