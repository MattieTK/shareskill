import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { Controller } from "./controller.ts";
import { parseEmails } from "./result.ts";
import {
	counts,
	filterAvailable,
	isBusy,
	listBadge,
	opKey,
	openTransferFor,
	STATUS_LABELS,
	VISIBILITY_HINTS,
	VISIBILITY_LABELS,
	VISIBILITY_NOW,
	type Op,
	type PanelState,
	type Tab,
} from "./state.ts";
import type { AvailableSkill, MySkill, PanelSnapshot, Transfer, Visibility } from "./types.ts";

/**
 * The control panel UI. All untrusted strings (skill names, descriptions,
 * emails, server messages) are rendered as JSX text children, which Preact
 * escapes; nothing here sets innerHTML.
 */

interface Props {
	state: PanelState;
	ctl: Controller;
}

const INSTALLED_COPIES = "Copies already installed on people's machines are not removed.";

function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** While a set_skill_listed call runs, show the value the user just chose. */
function pendingListed(state: PanelState, key: string): boolean | undefined {
	const op = state.ops[key];
	return op?.status === "running" && typeof op.call.arguments.listed === "boolean" ? op.call.arguments.listed : undefined;
}

function formatDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// ---------------------------------------------------------------------------
// Shell

export function PanelView({ state, ctl }: Props) {
	if (state.phase === "loading" && !state.snapshot) {
		return (
			<main class="panel" aria-busy="true">
				<Header ctl={ctl} state={state} />
				<p class="placeholder">Loading your skills…</p>
			</main>
		);
	}
	if (!state.snapshot) {
		return (
			<main class="panel">
				<Header ctl={ctl} state={state} />
				<div class="callout error" role="alert">
					<p>Couldn't load the control panel: {state.loadError ?? "unknown error"}</p>
					<button type="button" onClick={() => void ctl.refresh()}>
						Try again
					</button>
				</div>
			</main>
		);
	}
	const snapshot = state.snapshot;
	return (
		<main class="panel">
			<Header ctl={ctl} state={state} />
			{state.loadError && (
				<p class="inline-note error" role="alert">
					Couldn't refresh: {state.loadError}
				</p>
			)}
			<Tabs state={state} ctl={ctl} snapshot={snapshot} />
			<section role="tabpanel" id={`panel-${state.tab}`} aria-labelledby={`tab-${state.tab}`}>
				{state.tab === "mine" && <MySkills state={state} ctl={ctl} snapshot={snapshot} />}
				{state.tab === "list" && <SkillList state={state} ctl={ctl} snapshot={snapshot} />}
				{state.tab === "transfers" && <Transfers state={state} ctl={ctl} snapshot={snapshot} />}
			</section>
		</main>
	);
}

function Header({ state, ctl }: Props) {
	const me = state.snapshot?.me;
	return (
		<header class="header">
			<div class="title">
				<span class="brand">shareskill</span>
				{me && (
					<span class="muted who" title={me.email}>
						@{me.handle}
					</span>
				)}
			</div>
			<button
				type="button"
				class="ghost icon"
				onClick={() => void ctl.refresh()}
				disabled={state.refreshing}
				aria-label="Refresh"
				title="Refresh"
			>
				<span aria-hidden="true" class={state.refreshing ? "spin" : ""}>
					↻
				</span>
			</button>
		</header>
	);
}

function Tabs({ state, ctl, snapshot }: Props & { snapshot: PanelSnapshot }) {
	const c = counts(snapshot);
	const tabs: { id: Tab; label: string; count: number; alert?: boolean }[] = [
		{ id: "mine", label: "My skills", count: c.mySkills },
		{ id: "list", label: "My skill list", count: c.listed },
		{ id: "transfers", label: "Transfers", count: c.incomingOpen + c.outgoingOpen, alert: c.incomingOpen > 0 },
	];
	return (
		<div class="tabs" role="tablist" aria-label="Sections">
			{tabs.map((tab) => (
				<button
					type="button"
					role="tab"
					id={`tab-${tab.id}`}
					aria-selected={state.tab === tab.id}
					aria-controls={`panel-${tab.id}`}
					class={state.tab === tab.id ? "tab active" : "tab"}
					onClick={() => ctl.setTab(tab.id)}
				>
					{tab.label}
					<span class={tab.alert ? "count alert" : "count"}>{tab.count}</span>
				</button>
			))}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Op status (progress, result, error, confirmation)

function OpStatus({ op, opKey: key, ctl, ttlMinutes }: { op: Op | undefined; opKey: string; ctl: Controller; ttlMinutes: number }) {
	const [linkFailed, setLinkFailed] = useState(false);
	if (!op) return null;
	if (op.confirmation && (op.status === "confirm" || op.status === "running")) {
		const running = op.status === "running";
		return (
			<div class="callout confirm" role="group" aria-label="Confirmation needed">
				<p class="callout-title">Needs your confirmation</p>
				<p>{op.confirmation.message}</p>
				<p class="muted small">
					Open the confirmation page, sign in and press Confirm, then come back here. The link expires in {ttlMinutes} minutes.
				</p>
				{linkFailed && (
					<p class="small">
						Your app couldn't open the link. Open this address in your browser: <span class="mono break">{op.confirmation.url}</span>
					</p>
				)}
				{op.confirmationNote && <p class="small warn-text">{op.confirmationNote}</p>}
				<div class="actions">
					<button
						type="button"
						class={op.opened ? "" : "primary"}
						disabled={running}
						onClick={async () => setLinkFailed(!(await ctl.openConfirmation(key)))}
					>
						Open confirmation page
					</button>
					<button type="button" class={op.opened ? "primary" : ""} disabled={running} onClick={() => void ctl.confirm(key)}>
						{running ? "Checking…" : "I've confirmed"}
					</button>
					<button type="button" class="ghost" disabled={running} onClick={() => ctl.dismiss(key)}>
						Cancel
					</button>
				</div>
			</div>
		);
	}
	if (op.status === "running") return <p class="inline-note muted" aria-live="polite">Working…</p>;
	const tone = op.status === "error" ? "error" : op.status === "notice" ? "notice" : "success";
	return (
		<div class={`inline-note ${tone}`} role={tone === "error" ? "alert" : "status"}>
			<span>{op.message}</span>
			<button type="button" class="ghost tiny" aria-label="Dismiss" onClick={() => ctl.dismiss(key)}>
				×
			</button>
		</div>
	);
}

// ---------------------------------------------------------------------------
// My skills

function MySkills({ state, ctl, snapshot }: Props & { snapshot: PanelSnapshot }) {
	const c = counts(snapshot);
	// Deleted skills vanish from the snapshot; keep their result visible here.
	const orphanDeletes = Object.entries(state.ops).filter(
		([key]) => key.startsWith("delete:") && !snapshot.my_skills.some((skill) => opKey.remove(skill.id) === key),
	);
	return (
		<div class="section">
			<p class="strip muted">
				{plural(c.mySkills, "skill")} · {plural(c.installs, "install")} · {plural(c.mcpUsers, "MCP user")}
			</p>
			{orphanDeletes.map(([key, op]) => (
				<OpStatus key={key} op={op} opKey={key} ctl={ctl} ttlMinutes={snapshot.limits.confirmation_ttl_minutes} />
			))}
			{snapshot.my_skills.length === 0 ? (
				<p class="placeholder">
					You haven't published any skills yet. Publish one with the CLI (<span class="mono">shareskill publish &lt;dir&gt;</span>) or ask
					your agent to publish it.
				</p>
			) : (
				<ul class="cards">
					{snapshot.my_skills.map((skill) => (
						<SkillCard key={skill.id} skill={skill} state={state} ctl={ctl} snapshot={snapshot} />
					))}
				</ul>
			)}
		</div>
	);
}

type Drawer = "people" | "transfer" | "delete" | null;

function SkillCard({ skill, state, ctl, snapshot }: Props & { skill: MySkill; snapshot: PanelSnapshot }) {
	const [drawer, setDrawer] = useState<Drawer>(null);
	const ttl = snapshot.limits.confirmation_ttl_minutes;
	const visKey = opKey.visibility(skill.id);
	const listedKey = opKey.listed(skill.id);
	const pending = openTransferFor(snapshot, skill.id);
	const toggle = (next: Drawer) => setDrawer(drawer === next ? null : next);

	const setVisibility = (visibility: Visibility) => {
		if (visibility === skill.visibility) return;
		if (visibility === "people" && skill.grants.length === 0) setDrawer("people");
		void ctl.run(visKey, { name: "share_skill", arguments: { id: skill.id, visibility } });
	};

	return (
		<li class="card">
			<div class="card-head">
				<div class="card-title">
					<span class="name">{skill.name}</span>
					<span class="muted mono small">{skill.id}</span>
					{skill.latest_version !== null && <span class="pill">v{skill.latest_version}</span>}
				</div>
				<VisibilityControl skill={skill} busy={isBusy(state, visKey)} onChange={setVisibility} />
			</div>
			{skill.description && <p class="desc">{skill.description}</p>}
			<div class="meta">
				<span>{plural(skill.installs, "install")}</span>
				<span>{plural(skill.mcp_users, "MCP user")}</span>
				<span>updated {formatDate(skill.updated_at)}</span>
				<label class="switch-label">
					<input
						type="checkbox"
						role="switch"
						checked={pendingListed(state, listedKey) ?? skill.listed}
						disabled={isBusy(state, listedKey)}
						onChange={(event) =>
							void ctl.run(listedKey, { name: "set_skill_listed", arguments: { id: skill.id, listed: (event.target as HTMLInputElement).checked } })
						}
					/>
					In my skill list
				</label>
			</div>
			<p class="muted small vis-hint">{VISIBILITY_NOW[skill.visibility]}</p>
			<OpStatus op={state.ops[visKey]} opKey={visKey} ctl={ctl} ttlMinutes={ttl} />
			<OpStatus op={state.ops[listedKey]} opKey={listedKey} ctl={ctl} ttlMinutes={ttl} />
			{pending && <PendingTransfer transfer={pending} state={state} ctl={ctl} />}
			<div class="card-actions">
				<button type="button" class={drawer === "people" ? "ghost on" : "ghost"} aria-expanded={drawer === "people"} onClick={() => toggle("people")}>
					People ({skill.grants.length})
				</button>
				<button
					type="button"
					class={drawer === "transfer" ? "ghost on" : "ghost"}
					aria-expanded={drawer === "transfer"}
					disabled={Boolean(pending)}
					title={pending ? "A transfer is already open" : undefined}
					onClick={() => toggle("transfer")}
				>
					Transfer…
				</button>
				<button type="button" class={drawer === "delete" ? "ghost danger on" : "ghost danger"} aria-expanded={drawer === "delete"} onClick={() => toggle("delete")}>
					Delete…
				</button>
			</div>
			{drawer === "people" && <PeopleEditor skill={skill} state={state} ctl={ctl} snapshot={snapshot} />}
			{drawer === "transfer" && <TransferForm skill={skill} state={state} ctl={ctl} snapshot={snapshot} />}
			{drawer === "delete" && <DeleteBox skill={skill} state={state} ctl={ctl} snapshot={snapshot} onKeep={() => setDrawer(null)} />}
		</li>
	);
}

function VisibilityControl({ skill, busy, onChange }: { skill: MySkill; busy: boolean; onChange: (v: Visibility) => void }) {
	const name = `vis-${skill.id}`;
	return (
		<div class="segmented" role="radiogroup" aria-label={`Visibility of ${skill.id}`}>
			{(Object.keys(VISIBILITY_LABELS) as Visibility[]).map((value) => (
				<label class={skill.visibility === value ? "seg active" : "seg"} title={VISIBILITY_HINTS[value]}>
					<input type="radio" name={name} value={value} checked={skill.visibility === value} disabled={busy} onChange={() => onChange(value)} />
					{VISIBILITY_LABELS[value]}
				</label>
			))}
		</div>
	);
}

function PeopleEditor({ skill, state, ctl, snapshot }: Props & { skill: MySkill; snapshot: PanelSnapshot }) {
	const [text, setText] = useState("");
	const [invalid, setInvalid] = useState<string[]>([]);
	const key = opKey.people(skill.id);
	const busy = isBusy(state, key);

	const add = async (event: Event) => {
		event.preventDefault();
		const { emails, invalid: bad } = parseEmails(text);
		setInvalid(bad);
		if (bad.length > 0 || emails.length === 0) return;
		const outcome = await ctl.run(key, { name: "share_skill", arguments: { id: skill.id, emails } });
		if (outcome.kind === "ok") setText("");
	};

	return (
		<div class="drawer">
			{skill.grants.length === 0 ? (
				<p class="muted small">Not shared with anyone yet.</p>
			) : (
				<ul class="chips" aria-label="Shared with">
					{skill.grants.map((grant) => (
						<li class="chip">
							<span class="mono">{grant.email}</span>
							{!grant.signed_up && <span class="pill subtle">invited</span>}
							<button
								type="button"
								class="ghost tiny"
								aria-label={`Stop sharing with ${grant.email}`}
								disabled={busy}
								onClick={() => void ctl.run(key, { name: "unshare_skill", arguments: { id: skill.id, emails: [grant.email] } })}
							>
								×
							</button>
						</li>
					))}
				</ul>
			)}
			<form class="row" onSubmit={add}>
				<input
					type="text"
					inputMode="email"
					autoComplete="off"
					placeholder="colleague@company.com"
					aria-label="Emails to share with"
					value={text}
					onInput={(event) => setText((event.target as HTMLInputElement).value)}
					disabled={busy}
				/>
				<button type="submit" disabled={busy || text.trim() === ""}>
					Add
				</button>
			</form>
			{invalid.length > 0 && <p class="small error-text">Not an email address: {invalid.join(", ")}</p>}
			<p class="muted small">
				People who haven't signed up yet get an invite email (at most {snapshot.limits.invites_per_sender_per_day} a day).
				{skill.visibility === "private" && " Adding people to a private skill switches it to People."}
				{skill.visibility === "company" && " While visibility is Company, everyone can see it anyway."}
			</p>
			<OpStatus op={state.ops[key]} opKey={key} ctl={ctl} ttlMinutes={snapshot.limits.confirmation_ttl_minutes} />
		</div>
	);
}

function TransferForm({ skill, state, ctl, snapshot }: Props & { skill: MySkill; snapshot: PanelSnapshot }) {
	const [email, setEmail] = useState("");
	const key = opKey.transfer(skill.id);
	const busy = isBusy(state, key);
	const submit = (event: Event) => {
		event.preventDefault();
		const to = email.trim().toLowerCase();
		if (to) void ctl.run(key, { name: "transfer_skill", arguments: { id: skill.id, to_email: to } });
	};
	return (
		<div class="drawer">
			<form class="row" onSubmit={submit}>
				<input
					type="email"
					autoComplete="off"
					placeholder="new-owner@company.com"
					aria-label="New owner's email"
					value={email}
					onInput={(event) => setEmail((event.target as HTMLInputElement).value)}
					disabled={busy}
				/>
				<button type="submit" disabled={busy || email.trim() === ""}>
					Offer transfer
				</button>
			</form>
			<p class="muted small">
				You confirm first, then they must accept within {snapshot.limits.transfer_ttl_days} days. You stay the owner until they accept; the id{" "}
				<span class="mono">{skill.id}</span> doesn't change.
			</p>
			<OpStatus op={state.ops[key]} opKey={key} ctl={ctl} ttlMinutes={snapshot.limits.confirmation_ttl_minutes} />
		</div>
	);
}

function DeleteBox({ skill, state, ctl, snapshot, onKeep }: Props & { skill: MySkill; snapshot: PanelSnapshot; onKeep: () => void }) {
	const key = opKey.remove(skill.id);
	const op = state.ops[key];
	const busy = isBusy(state, key);
	return (
		<div class="drawer danger-zone">
			{!op && (
				<>
					<p>
						Delete <span class="mono">{skill.id}</span> from shareskill? Nobody will be able to find, install or update it, and all its versions are
						removed.
					</p>
					<p>
						<strong>{INSTALLED_COPIES}</strong>
					</p>
					<div class="actions">
						<button type="button" class="danger-fill" disabled={busy} onClick={() => void ctl.run(key, { name: "delete_skill", arguments: { id: skill.id } })}>
							Delete skill
						</button>
						<button type="button" class="ghost" onClick={onKeep}>
							Keep it
						</button>
					</div>
				</>
			)}
			<OpStatus op={op} opKey={key} ctl={ctl} ttlMinutes={snapshot.limits.confirmation_ttl_minutes} />
		</div>
	);
}

function PendingTransfer({ transfer, state, ctl }: Props & { transfer: Transfer }) {
	const key = opKey.respond(transfer.id);
	return (
		<div class="callout notice small">
			<span>
				{transfer.status === "awaiting_sender" ? "Transfer to " : "Offered to "}
				<span class="mono">{transfer.to_email}</span> — {STATUS_LABELS[transfer.status]} (until {formatDate(transfer.expires_at)}).
			</span>
			<button
				type="button"
				class="ghost tiny-text"
				disabled={isBusy(state, key)}
				onClick={() => void ctl.run(key, { name: "respond_to_transfer", arguments: { transfer_id: transfer.id, accept: false } })}
			>
				Cancel transfer
			</button>
		</div>
	);
}

// ---------------------------------------------------------------------------
// My skill list

function SkillList({ state, ctl, snapshot }: Props & { snapshot: PanelSnapshot }) {
	const shown = filterAvailable(snapshot.available_skills, state.filter);
	return (
		<div class="section">
			<p class="strip muted">
				Choose which colleagues' skills appear as native skills in MCP clients that support them. Skills shared with you are listed by default;
				company-wide skills only once you add them. Your own skills are listed by default (switch them under My skills).
			</p>
			<input
				type="search"
				class="filter"
				placeholder="Filter by name, description or author"
				aria-label="Filter skills"
				value={state.filter}
				onInput={(event) => ctl.setFilter((event.target as HTMLInputElement).value)}
			/>
			{snapshot.truncated && (
				<p class="muted small">
					Showing {snapshot.available_skills.length} skills (shared with you first, then the most recently updated). Ask your agent to search for
					others.
				</p>
			)}
			{snapshot.available_skills.length === 0 ? (
				<p class="placeholder">Nobody has shared a skill with you yet, and there are no company-wide skills.</p>
			) : shown.length === 0 ? (
				<p class="placeholder">No skills match “{state.filter}”.</p>
			) : (
				<ul class="rows">
					{shown.map((skill) => (
						<ListRow key={skill.id} skill={skill} state={state} ctl={ctl} snapshot={snapshot} />
					))}
				</ul>
			)}
		</div>
	);
}

function ListRow({ skill, state, ctl, snapshot }: Props & { skill: AvailableSkill; snapshot: PanelSnapshot }) {
	const key = opKey.listed(skill.id);
	const badge = listBadge(skill);
	const author = skill.author.display_name ? `${skill.author.display_name} (@${skill.author.handle})` : `@${skill.author.handle}`;
	const busy = isBusy(state, key);
	const pinned = skill.pinned_version ?? null;
	const autoUpdate = skill.auto_update === true;
	const hasUpdate = skill.listed && !autoUpdate && pinned !== null && skill.latest_version !== null && pinned < skill.latest_version;
	return (
		<li class="row-item">
			<label class="row-main">
				<input
					type="checkbox"
					role="switch"
					checked={pendingListed(state, key) ?? skill.listed}
					disabled={busy}
					aria-label={`List ${skill.id} in my MCP skill list`}
					onChange={(event) =>
						void ctl.run(key, { name: "set_skill_listed", arguments: { id: skill.id, listed: (event.target as HTMLInputElement).checked } })
					}
				/>
				<span class="row-text">
					<span class="row-title">
						<span class="name">{skill.name}</span>
						{badge && <span class={`pill ${badge}`}>{badge}</span>}
						<span class="pill subtle">{skill.access === "company" ? "company" : "shared with you"}</span>
						{skill.listed && autoUpdate && <span class="pill subtle">auto-update</span>}
						{skill.listed && !autoUpdate && pinned !== null && <span class="pill subtle">pinned v{pinned}</span>}
						{hasUpdate && <span class="pill added">v{skill.latest_version} available</span>}
					</span>
					<span class="muted small">
						<span class="mono">{skill.id}</span> · {author}
					</span>
					{skill.description && <span class="desc">{skill.description}</span>}
				</span>
			</label>
			{skill.listed && (
				<div class="actions">
					{hasUpdate && skill.latest_version !== null && (
						<button
							type="button"
							class="primary tiny-text"
							disabled={busy}
							onClick={() =>
								void ctl.run(key, {
									name: "set_skill_listed",
									arguments: { id: skill.id, listed: true, version: skill.latest_version },
								})
							}
						>
							Update to v{skill.latest_version}
						</button>
					)}
					<button
						type="button"
						class="ghost tiny-text"
						disabled={busy}
						onClick={() =>
							void ctl.run(key, {
								name: "set_skill_listed",
								arguments: { id: skill.id, listed: true, auto_update: !autoUpdate },
							})
						}
					>
						{autoUpdate ? "Pin version" : "Enable auto-update"}
					</button>
				</div>
			)}
			<OpStatus op={state.ops[key]} opKey={key} ctl={ctl} ttlMinutes={snapshot.limits.confirmation_ttl_minutes} />
		</li>
	);
}

// ---------------------------------------------------------------------------
// Transfers

function Transfers({ state, ctl, snapshot }: Props & { snapshot: PanelSnapshot }) {
	const { incoming, outgoing } = snapshot.transfers;
	return (
		<div class="section">
			<h2 class="sub">Offered to you</h2>
			{incoming.length === 0 ? (
				<p class="placeholder">No transfers offered to you.</p>
			) : (
				<ul class="rows">
					{incoming.map((transfer) => (
						<TransferRow key={transfer.id} transfer={transfer} state={state} ctl={ctl} snapshot={snapshot} />
					))}
				</ul>
			)}
			<h2 class="sub">Offered by you</h2>
			<p class="muted small">The recipient has to accept; you stay the owner until they do.</p>
			{outgoing.length === 0 ? (
				<p class="placeholder">You haven't offered any skills. Use Transfer… on one of your skills.</p>
			) : (
				<ul class="rows">
					{outgoing.map((transfer) => (
						<TransferRow key={transfer.id} transfer={transfer} state={state} ctl={ctl} snapshot={snapshot} />
					))}
				</ul>
			)}
		</div>
	);
}

function TransferRow({ transfer, state, ctl, snapshot }: Props & { transfer: Transfer; snapshot: PanelSnapshot }) {
	const key = opKey.respond(transfer.id);
	const busy = isBusy(state, key);
	const incoming = transfer.direction === "incoming";
	const open = transfer.status === "awaiting_recipient" || (!incoming && transfer.status === "awaiting_sender");
	const respond = (accept: boolean) =>
		void ctl.run(key, { name: "respond_to_transfer", arguments: { transfer_id: transfer.id, accept } });
	let who: ComponentChildren;
	if (incoming) {
		who = (
			<>
				from {transfer.from.display_name ?? `@${transfer.from.handle}`} <span class="mono">({transfer.from.email})</span>
			</>
		);
	} else {
		who = (
			<>
				to <span class="mono">{transfer.to_email}</span>
			</>
		);
	}
	return (
		<li class="row-item">
			<div class="row-text">
				<span class="row-title">
					<span class="mono name">{transfer.skill_id}</span>
					<span class={open ? "pill open" : "pill subtle"}>{STATUS_LABELS[transfer.status]}</span>
				</span>
				<span class="muted small">
					{who} · {open ? `expires ${formatDate(transfer.expires_at)}` : formatDate(transfer.updated_at)}
				</span>
				{incoming && open && <span class="small">Accepting makes you the owner of this skill.</span>}
			</div>
			{open && (
				<div class="actions">
					{incoming ? (
						<>
							<button type="button" class="primary" disabled={busy} onClick={() => respond(true)}>
								Accept
							</button>
							<button type="button" disabled={busy} onClick={() => respond(false)}>
								Decline
							</button>
						</>
					) : (
						<button type="button" class="ghost" disabled={busy} onClick={() => respond(false)}>
							Cancel transfer
						</button>
					)}
				</div>
			)}
			<OpStatus op={state.ops[key]} opKey={key} ctl={ctl} ttlMinutes={snapshot.limits.confirmation_ttl_minutes} />
		</li>
	);
}
