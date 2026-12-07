import type { Outcome } from "./result.ts";
import type { AvailableSkill, PanelSnapshot, PendingConfirmation, ToolCall, Transfer } from "./types.ts";

/**
 * View state and its reducer: pure, so it is unit-tested without a host.
 *
 * Every write is an "op" keyed by what it acts on (e.g. `visibility:@a/b`), so
 * each row shows its own progress, result, error or pending confirmation.
 */

export type Tab = "mine" | "list" | "transfers";

export type OpStatus = "running" | "confirm" | "success" | "notice" | "error";

export interface Op {
	status: OpStatus;
	/** The original call (never carries a confirmation_id). */
	call: ToolCall;
	message?: string;
	/** Set while the server waits for a browser confirmation (status "confirm", or "running" during the re-call). */
	confirmation?: PendingConfirmation;
	/** A note on the confirmation box, e.g. "not confirmed yet". */
	confirmationNote?: string;
	/** Whether the user has opened the confirmation page (enables "I've confirmed"). */
	opened?: boolean;
}

export interface PanelState {
	phase: "loading" | "ready" | "error";
	snapshot: PanelSnapshot | null;
	loadError: string | null;
	refreshing: boolean;
	tab: Tab;
	filter: string;
	ops: Record<string, Op>;
}

export type Action =
	| { type: "snapshot/refreshing" }
	| { type: "snapshot/loaded"; snapshot: PanelSnapshot }
	| { type: "snapshot/failed"; message: string }
	| { type: "tab"; tab: Tab }
	| { type: "filter"; filter: string }
	| { type: "op/start"; key: string; call: ToolCall; retryingConfirmation?: boolean }
	| { type: "op/result"; key: string; outcome: Outcome }
	| { type: "op/opened"; key: string }
	| { type: "op/dismiss"; key: string };

export const initialState: PanelState = {
	phase: "loading",
	snapshot: null,
	loadError: null,
	refreshing: false,
	tab: "mine",
	filter: "",
	ops: {},
};

/** Error codes that mean "the confirmation exists but isn't confirmed yet": keep the box open. */
const STILL_PENDING = new Set(["confirmation_required"]);

function withOp(state: PanelState, key: string, op: Op | undefined): PanelState {
	const ops = { ...state.ops };
	if (op) ops[key] = op;
	else delete ops[key];
	return { ...state, ops };
}

export function reducer(state: PanelState, action: Action): PanelState {
	switch (action.type) {
		case "snapshot/refreshing":
			return { ...state, refreshing: true };
		case "snapshot/loaded":
			return { ...state, phase: "ready", snapshot: action.snapshot, loadError: null, refreshing: false };
		case "snapshot/failed":
			// Keep showing the last good snapshot; only an initial load failure is a page-level error.
			return state.snapshot
				? { ...state, refreshing: false, loadError: action.message }
				: { ...state, phase: "error", refreshing: false, loadError: action.message };
		case "tab":
			return { ...state, tab: action.tab };
		case "filter":
			return { ...state, filter: action.filter };
		case "op/start": {
			const previous = state.ops[action.key];
			const keep = action.retryingConfirmation && previous?.confirmation;
			return withOp(state, action.key, {
				status: "running",
				call: keep ? previous.call : action.call,
				confirmation: keep ? previous.confirmation : undefined,
				opened: keep ? previous.opened : undefined,
			});
		}
		case "op/result": {
			const previous = state.ops[action.key];
			if (!previous) return state;
			const { outcome } = action;
			switch (outcome.kind) {
				case "ok":
					return withOp(state, action.key, { status: "success", call: previous.call, message: outcome.message });
				case "cancelled":
					return withOp(state, action.key, { status: "notice", call: previous.call, message: outcome.message });
				case "confirmation":
					return withOp(state, action.key, { status: "confirm", call: previous.call, confirmation: outcome.confirmation });
				case "error":
					if (previous.confirmation && STILL_PENDING.has(outcome.code)) {
						return withOp(state, action.key, { ...previous, status: "confirm", confirmationNote: outcome.message });
					}
					return withOp(state, action.key, { status: "error", call: previous.call, message: outcome.message });
			}
			return state;
		}
		case "op/opened": {
			const previous = state.ops[action.key];
			return previous ? withOp(state, action.key, { ...previous, opened: true }) : state;
		}
		case "op/dismiss":
			return withOp(state, action.key, undefined);
	}
}

// ---------------------------------------------------------------------------
// Op keys

export const opKey = {
	visibility: (id: string) => `visibility:${id}`,
	people: (id: string) => `people:${id}`,
	transfer: (id: string) => `transfer:${id}`,
	remove: (id: string) => `delete:${id}`,
	listed: (id: string) => `listed:${id}`,
	respond: (transferId: string) => `respond:${transferId}`,
};

export function isBusy(state: PanelState, key: string): boolean {
	return state.ops[key]?.status === "running";
}

// ---------------------------------------------------------------------------
// Selectors

export const OPEN_TRANSFER: ReadonlySet<Transfer["status"]> = new Set(["awaiting_sender", "awaiting_recipient"]);

export interface Counts {
	mySkills: number;
	listed: number;
	available: number;
	incomingOpen: number;
	outgoingOpen: number;
	installs: number;
	mcpUsers: number;
}

export function counts(snapshot: PanelSnapshot): Counts {
	const mine = snapshot.my_skills;
	return {
		mySkills: mine.length,
		listed: mine.filter((skill) => skill.listed).length + snapshot.available_skills.filter((skill) => skill.listed).length,
		available: snapshot.available_skills.length,
		incomingOpen: snapshot.transfers.incoming.filter((t) => t.status === "awaiting_recipient").length,
		outgoingOpen: snapshot.transfers.outgoing.filter((t) => OPEN_TRANSFER.has(t.status)).length,
		installs: mine.reduce((sum, skill) => sum + skill.installs, 0),
		mcpUsers: mine.reduce((sum, skill) => sum + skill.mcp_users, 0),
	};
}

/**
 * Case-insensitive match on id, name, description and author, in a stable
 * display order (shared with you first, then by name) so rows don't jump when
 * a toggle reloads the snapshot.
 */
export function filterAvailable(skills: readonly AvailableSkill[], filter: string): AvailableSkill[] {
	const terms = filter.toLowerCase().split(/\s+/).filter(Boolean);
	const sorted = [...skills].sort(
		(a, b) => Number(b.access === "shared_with_you") - Number(a.access === "shared_with_you") || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
	);
	if (terms.length === 0) return sorted;
	return sorted.filter((skill) => {
		const haystack = `${skill.id} ${skill.name} ${skill.description} ${skill.author.handle} ${skill.author.display_name ?? ""}`.toLowerCase();
		return terms.every((term) => haystack.includes(term));
	});
}

/** "default" (listed because it's shared with you), "added" (a company skill you added), "hidden" (a default you hid) or null. */
export function listBadge(skill: Pick<AvailableSkill, "listed" | "listed_by_default">): "default" | "added" | "hidden" | null {
	if (skill.listed_by_default) return skill.listed ? "default" : "hidden";
	return skill.listed ? "added" : null;
}

/** The open outgoing transfer of one of my skills, if any. */
export function openTransferFor(snapshot: PanelSnapshot, skillId: string): Transfer | undefined {
	return snapshot.transfers.outgoing.find((t) => t.skill_id === skillId && OPEN_TRANSFER.has(t.status));
}

export const VISIBILITY_LABELS = { private: "Private", people: "People", company: "Company" } as const;

/** Who can see a skill now. */
export const VISIBILITY_NOW = {
	private: "Only you can see it.",
	people: "You and the people you add.",
	company: "Everyone at the company can find and install it.",
} as const;

/** Tooltips on the visibility choices. */
export const VISIBILITY_HINTS = {
	private: "Only you can see it.",
	people: "You and the people you add.",
	company: "Everyone at the company (needs your confirmation).",
} as const;

export const STATUS_LABELS: Record<Transfer["status"], string> = {
	awaiting_sender: "waiting for your confirmation",
	awaiting_recipient: "waiting for acceptance",
	accepted: "accepted",
	declined: "declined",
	cancelled: "cancelled",
	expired: "expired",
};
