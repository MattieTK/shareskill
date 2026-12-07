import { buildManifest, packBundle, sha256Hex, validateBundle, type BundleInputFile } from "@shareskill/core";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Tiny in-process implementation of the §9.2 subset the CLI uses, plus the
 * OAuth endpoints (DCR, /authorize auto-consent, /oauth/token with PKCE).
 */

interface Version {
  version: number;
  bytes: Uint8Array;
  sha256: string;
  manifest: { path: string; sha256: string; size: number; executable: boolean }[];
  changelog: string | null;
  created_at: string;
  executables: string[];
  allowedTools?: string;
}
interface Skill {
  id: string;
  namespace: string;
  name: string;
  description: string;
  owner: string;
  visibility: "private" | "people" | "company";
  grants: string[];
  versions: Version[];
}
interface Confirmation {
  id: string;
  action: string;
  status: "pending" | "confirmed" | "used" | "cancelled" | "expired";
  polls: number;
}

export interface FakeServer {
  url: string;
  close(): Promise<void>;
  state: {
    skills: Map<string, Skill>;
    installs: { id: string; version: number; client: string }[];
    confirmations: Map<string, Confirmation>;
    requests: { method: string; path: string; body?: any; auth?: string }[];
    /** Confirmations flip to this status after `confirmAfterPolls` polls. */
    confirmOutcome: "confirmed" | "cancelled" | "never";
    confirmAfterPolls: number;
    /** Serve wrong bytes from /b/dl. */
    corruptDownloads: boolean;
    /** Simulate an edge proxy (e.g. Cloudflare Access Managed OAuth) requiring Bearer auth on /b/*. */
    requireAuthOnBundles: boolean;
    tokens: Set<string>;
    refreshTokens: Set<string>;
    codes: Map<string, { challenge: string; redirectUri: string; clientId: string }>;
    clients: Set<string>;
    uploads: Map<string, { bytes?: Uint8Array; token: string }>;
  };
  addSkill(id: string, files: BundleInputFile[], opts?: { changelog?: string; visibility?: Skill["visibility"] }): Promise<Version>;
  /** Issues a valid access token without the OAuth dance. */
  issueToken(): string;
}

export const ME = { email: "jane@example.com", handle: "jane", display_name: "Jane", is_admin: false };

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function startFakeServer(): Promise<FakeServer> {
  const state: FakeServer["state"] = {
    skills: new Map(),
    installs: [],
    confirmations: new Map(),
    requests: [],
    confirmOutcome: "confirmed",
    confirmAfterPolls: 2,
    corruptDownloads: false,
    requireAuthOnBundles: false,
    tokens: new Set(),
    refreshTokens: new Set(),
    codes: new Map(),
    clients: new Set(),
    uploads: new Map(),
  };
  const downloads = new Map<string, Uint8Array>();
  let base = "";

  function summary(s: Skill) {
    const latest = s.versions[s.versions.length - 1]!;
    return {
      id: s.id,
      namespace: s.namespace,
      name: s.name,
      description: s.description,
      author: { handle: s.namespace, email: s.owner },
      visibility: s.visibility,
      access: s.owner === ME.email ? "owner" : "company",
      latest_version: latest.version,
      updated_at: latest.created_at,
    };
  }

  function versionInfo(v: Version) {
    return { version: v.version, sha256: v.sha256, size_bytes: v.bytes.length, file_count: v.manifest.length, changelog: v.changelog, created_at: v.created_at };
  }

  async function addVersion(id: string, bytes: Uint8Array, opts: { changelog?: string; visibility?: Skill["visibility"]; owner?: string } = {}): Promise<Version> {
    const [ns, name] = id.slice(1).split("/") as [string, string];
    const v = await validateBundle(bytes, { expectedName: name });
    if (v.errors.length) throw new Error(`fake server: invalid bundle ${JSON.stringify(v.errors)}`);
    let skill = state.skills.get(id);
    if (!skill) {
      skill = { id, namespace: ns, name, description: v.skill?.description ?? "", owner: opts.owner ?? ME.email, visibility: opts.visibility ?? "private", grants: [], versions: [] };
      state.skills.set(id, skill);
    }
    const version: Version = {
      version: skill.versions.length + 1,
      bytes,
      sha256: await sha256Hex(bytes),
      manifest: v.manifest,
      changelog: opts.changelog ?? null,
      created_at: new Date().toISOString(),
      executables: v.flags.executables,
      allowedTools: v.flags.allowedTools,
    };
    skill.versions.push(version);
    skill.description = v.skill?.description ?? skill.description;
    return version;
  }

  function confirmation(action: string) {
    const id = `conf_${randomBytes(4).toString("hex")}`;
    state.confirmations.set(id, { id, action, status: "pending", polls: 0 });
    return { confirmation_required: { confirmation_id: id, url: `/confirm/${id}-token`, message: `Confirm ${action}` } };
  }

  function confirmed(id: unknown): boolean {
    if (typeof id !== "string") return false;
    const c = state.confirmations.get(id);
    if (!c || c.status !== "confirmed") return false;
    c.status = "used";
    return true;
  }

  /** Like the Worker: retrying with a confirmation cancelled in the browser answers 200 {cancelled}. */
  function cancelledBy(id: unknown): boolean {
    return typeof id === "string" && state.confirmations.get(id)?.status === "cancelled";
  }
  const CANCELLED = { cancelled: true, message: "Cancelled: the confirmation was declined, so nothing was changed." };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const error = (res: ServerResponse, status: number, code: string, message: string, details?: unknown) =>
    json(res, status, { error: { code, message, ...(details ? { details } : {}) } });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", base);
    const method = req.method ?? "GET";
    const raw = await readBody(req);
    const path = url.pathname;
    let body: any;
    if ((req.headers["content-type"] ?? "").includes("application/json") && raw.length) body = JSON.parse(raw.toString("utf8"));
    if ((req.headers["content-type"] ?? "").includes("application/x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(raw.toString("utf8")));
    state.requests.push({ method, path, body, auth: req.headers.authorization });

    // --- OAuth -------------------------------------------------------------
    if (path === "/.well-known/oauth-authorization-server") {
      return json(res, 200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/oauth/token`, registration_endpoint: `${base}/oauth/register`, code_challenge_methods_supported: ["S256"] });
    }
    if (path === "/oauth/register" && method === "POST") {
      if (body?.token_endpoint_auth_method !== "none" || body?.redirect_uris?.[0] !== "http://127.0.0.1/callback") return json(res, 400, { error: "invalid_client_metadata" });
      const clientId = `client_${randomBytes(4).toString("hex")}`;
      state.clients.add(clientId);
      return json(res, 201, { client_id: clientId, redirect_uris: body.redirect_uris });
    }
    if (path === "/authorize" && method === "GET") {
      const p = url.searchParams;
      const redirect = p.get("redirect_uri") ?? "";
      const okRedirect = /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect);
      if (!state.clients.has(p.get("client_id") ?? "") || !okRedirect || p.get("code_challenge_method") !== "S256" || p.get("response_type") !== "code") {
        return json(res, 400, { error: "invalid_request" });
      }
      const code = `code_${randomBytes(6).toString("hex")}`;
      state.codes.set(code, { challenge: p.get("code_challenge") ?? "", redirectUri: redirect, clientId: p.get("client_id") ?? "" });
      const to = new URL(redirect);
      to.searchParams.set("code", code);
      to.searchParams.set("state", p.get("state") ?? "");
      res.writeHead(302, { Location: to.toString() });
      res.end();
      return;
    }
    if (path === "/oauth/token" && method === "POST") {
      if (body?.grant_type === "authorization_code") {
        const entry = state.codes.get(body.code);
        state.codes.delete(body.code);
        const challenge = b64url(createHash("sha256").update(String(body.code_verifier ?? "")).digest());
        if (!entry || entry.challenge !== challenge || entry.redirectUri !== body.redirect_uri || entry.clientId !== body.client_id) {
          return json(res, 400, { error: "invalid_grant" });
        }
      } else if (body?.grant_type === "refresh_token") {
        if (!state.refreshTokens.delete(body.refresh_token)) return json(res, 400, { error: "invalid_grant" });
      } else return json(res, 400, { error: "unsupported_grant_type" });
      const access = issueToken();
      const refresh = `rt_${randomBytes(8).toString("hex")}`;
      state.refreshTokens.add(refresh);
      return json(res, 200, { access_token: access, refresh_token: refresh, token_type: "bearer", expires_in: 3600 });
    }

    // --- signed bundle URLs (no auth unless requireAuthOnBundles is set) -----
    const dl = /^\/b\/dl\/(.+)$/.exec(path);
    if (dl && method === "GET") {
      if (state.requireAuthOnBundles) {
        const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        if (!state.tokens.has(token)) return json(res, 401, { error: "invalid_token" });
      }
      const bytes = downloads.get(dl[1]!);
      if (!bytes) return error(res, 404, "not_found", "unknown token");
      const out = state.corruptDownloads ? new Uint8Array([...bytes.slice(0, -1), bytes[bytes.length - 1]! ^ 0xff]) : bytes;
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(Buffer.from(out));
      return;
    }
    const ul = /^\/b\/ul\/(.+)$/.exec(path);
    if (ul && method === "PUT") {
      if (state.requireAuthOnBundles) {
        const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        if (!state.tokens.has(token)) return json(res, 401, { error: "invalid_token" });
      }
      const slot = [...state.uploads.values()].find((u) => u.token === ul[1]);
      if (!slot || slot.bytes) return error(res, 410, "gone", "upload token used or unknown");
      slot.bytes = new Uint8Array(raw);
      return json(res, 201, { ok: true, size_bytes: raw.length });
    }

    // --- /api/v1 (bearer) ----------------------------------------------------
    if (!path.startsWith("/api/v1/")) return error(res, 404, "not_found", "no route");
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!state.tokens.has(token)) return json(res, 401, { error: "invalid_token" });
    const api = path.slice("/api/v1".length);

    if (api === "/me" && method === "GET") return json(res, 200, { ...ME, counts: { skills_owned: 0, shared_with_me: 0, installs: state.installs.length } });
    if (api === "/skills" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      return json(res, 200, { skills: [...state.skills.values()].filter((s) => !q || s.name.includes(q) || s.description.includes(q)).map(summary) });
    }
    const sk = /^\/skills\/([^/]+)\/([^/]+)(\/[a-z]+)?$/.exec(api);
    if (sk) {
      const id = `@${decodeURIComponent(sk[1]!)}/${decodeURIComponent(sk[2]!)}`;
      const skill = state.skills.get(id);
      if (!skill) return error(res, 404, "not_found", `Skill ${id} not found`);
      const sub = sk[3];
      if (!sub && method === "GET") {
        const latest = skill.versions[skill.versions.length - 1]!;
        return json(res, 200, {
          ...summary(skill),
          version: latest.version,
          created_at: skill.versions[0]!.created_at,
          frontmatter: { name: skill.name, description: skill.description },
          manifest: latest.manifest,
          skill_md: "---\nname: x\n---\n",
          flags: { executables: latest.executables },
          versions: skill.versions.map(versionInfo),
        });
      }
      if (sub === "/download" && method === "POST") {
        const v = body?.version ? skill.versions[body.version - 1] : skill.versions[skill.versions.length - 1];
        if (!v) return error(res, 404, "not_found", "no such version");
        const t = randomBytes(8).toString("hex");
        downloads.set(t, v.bytes);
        return json(res, 200, { id, url: `/b/dl/${t}`, sha256: v.sha256, version: v.version, manifest: v.manifest, flags: { executables: v.executables, ...(v.allowedTools ? { allowed_tools: v.allowedTools } : {}) } });
      }
      if (sub === "/share" && method === "POST") {
        if (body?.visibility === "company" && cancelledBy(body?.confirmation_id)) return json(res, 200, CANCELLED);
        if (body?.visibility === "company" && !confirmed(body?.confirmation_id)) return json(res, 202, confirmation("share.company"));
        if (body?.visibility) skill.visibility = body.visibility;
        if (body?.emails) skill.grants.push(...body.emails);
        return json(res, 200, { skill: summary(skill), grants: skill.grants, invited: body?.emails ?? [] });
      }
      if (sub === "/stats" && method === "GET") {
        const mine = state.installs.filter((i) => i.id === id);
        return json(res, 200, { id, total_installs: mine.length, by_version: [], by_client: [] });
      }
      if (!sub && method === "DELETE") {
        if (cancelledBy(body?.confirmation_id)) return json(res, 200, CANCELLED);
        if (!confirmed(body?.confirmation_id)) return json(res, 202, confirmation("skill.delete"));
        state.skills.delete(id);
        return json(res, 200, { deleted: true, id, message: `Deleted ${id}. Installed copies are not removed.` });
      }
    }
    if (api === "/uploads" && method === "POST") {
      const uploadId = `up_${randomBytes(4).toString("hex")}`;
      const t = randomBytes(8).toString("hex");
      state.uploads.set(uploadId, { token: t });
      return json(res, 201, { upload_id: uploadId, url: `${base}/b/ul/${t}` });
    }
    const fin = /^\/uploads\/([^/]+)\/finalize$/.exec(api);
    if (fin && method === "POST") {
      const slot = state.uploads.get(fin[1]!);
      if (!slot?.bytes) return error(res, 404, "upload_not_found", "no such upload");
      const v = await validateBundle(slot.bytes);
      if (v.errors.length) return error(res, 422, "validation_failed", "invalid", { errors: v.errors, warnings: v.warnings });
      const acks: string[] = body?.acknowledge_findings ?? [];
      const unacked = v.findings.filter((f) => !acks.includes(f.id));
      if (unacked.length) return json(res, 200, { findings: unacked, message: "acknowledge to publish" });
      if (v.findings.length && !confirmed(body?.confirmation_id)) return json(res, 202, confirmation("publish.ack_findings"));
      const id = `@${ME.handle}/${v.skill!.name}`;
      const version = await addVersion(id, slot.bytes, { changelog: body?.changelog, visibility: body?.visibility });
      state.uploads.delete(fin[1]!);
      return json(res, 201, { skill: summary(state.skills.get(id)!), version: versionInfo(version) });
    }
    const conf = /^\/confirmations\/([^/]+)$/.exec(api);
    if (conf && method === "GET") {
      const c = state.confirmations.get(conf[1]!);
      if (!c) return error(res, 404, "not_found", "no such confirmation");
      c.polls++;
      if (c.status === "pending" && state.confirmOutcome !== "never" && c.polls >= state.confirmAfterPolls) c.status = state.confirmOutcome;
      return json(res, 200, { id: c.id, status: c.status, action: c.action, expires_at: new Date(Date.now() + 600_000).toISOString() });
    }
    if (api === "/updates" && method === "POST") {
      const updates = [];
      for (const i of body.installed as { id: string; version: number }[]) {
        const s = state.skills.get(i.id);
        if (!s) continue;
        const newer = s.versions.filter((v) => v.version > i.version);
        if (newer.length === 0) continue;
        const from = s.versions[i.version - 1];
        const to = s.versions[s.versions.length - 1]!;
        const before = new Map((from?.manifest ?? []).map((m) => [m.path, m.sha256]));
        const after = new Map(to.manifest.map((m) => [m.path, m.sha256]));
        updates.push({
          id: i.id,
          installed_version: i.version,
          latest_version: to.version,
          versions: newer.map((v) => ({ version: v.version, changelog: v.changelog, created_at: v.created_at })),
          diff: {
            added: [...after.keys()].filter((p) => !before.has(p)),
            removed: [...before.keys()].filter((p) => !after.has(p)),
            modified: [...after.keys()].filter((p) => before.has(p) && before.get(p) !== after.get(p)),
          },
        });
      }
      return json(res, 200, { updates });
    }
    if (api === "/stats" && method === "GET") {
      const owned = [...state.skills.values()].filter((s) => s.owner === ME.email);
      return json(res, 200, {
        skills: owned.map((s) => {
          const mine = state.installs.filter((i) => i.id === s.id);
          const count = <K extends "version" | "client">(key: K) =>
            [...new Set(mine.map((i) => i[key]))].map((value) => ({ [key]: value, installs: mine.filter((i) => i[key] === value).length }));
          return { id: s.id, total_installs: mine.length, by_version: count("version"), by_client: count("client") };
        }),
      });
    }
    if (api === "/installs" && method === "POST") {
      state.installs.push(body);
      return json(res, 200, { ok: true });
    }
    if (api === "/transfers" && method === "GET") return json(res, 200, { transfers: [] });
    return error(res, 404, "not_found", `no route ${method} ${api}`);
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "internal", message: String(e) } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  function issueToken(): string {
    const t = `at_${randomBytes(8).toString("hex")}`;
    state.tokens.add(t);
    return t;
  }

  return {
    url: base,
    state,
    issueToken,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
    async addSkill(id, files, opts) {
      return addVersion(id, await packBundle(files), { ...opts, owner: opts?.visibility === "company" ? "bob@example.com" : ME.email });
    },
  };
}

/** Writes a config.json pointing at the fake server with a valid token (skips the OAuth dance). */
export function loggedInConfig(server: FakeServer) {
  return {
    server: server.url,
    auth: { server: server.url, client_id: "client_test", access_token: server.issueToken(), refresh_token: undefined, email: ME.email, handle: ME.handle },
  };
}

export { buildManifest };
