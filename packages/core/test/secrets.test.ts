/**
 * Secret fixtures are assembled at runtime from fragments and deterministic
 * random strings so the repository never contains secret-shaped literals.
 */
import { describe, expect, it } from "vitest";
import {
  ALLOW_SECRET_MARKER,
  BUILTIN_RULES,
  findingId,
  parseExtraSecretPatterns,
  redactSecret,
  scanFiles,
  scanText,
  type Finding,
} from "../src/index.ts";
import { ALNUM, B64, enc, HEX, rnd, UPPER_ALNUM } from "./helpers.ts";

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const PEM_HEAD = (kind: string) => "-----BEGIN " + (kind ? kind + " " : "") + "PRIVATE" + " KEY-----";
const PEM_TAIL = (kind: string) => "-----END " + (kind ? kind + " " : "") + "PRIVATE" + " KEY-----";
const pemBody = () => "MII" + rnd(61, B64);

interface Case {
  rule: string;
  text: string;
  secret: string;
  severity?: Finding["severity"];
  path?: string;
}

function cases(): Case[] {
  const out: Case[] = [];
  const add = (rule: string, secret: string, text: string, severity?: Finding["severity"], path?: string) =>
    out.push({ rule, secret, text, ...(severity ? { severity } : {}), ...(path ? { path } : {}) });

  const gcpBody = pemBody();
  add(
    "gcp-service-account",
    gcpBody,
    [
      "{",
      '  "type": "service_account",',
      '  "project_id": "demo",',
      `  "private_key": "${PEM_HEAD("")}\\n${gcpBody}\\n${rnd(64, B64)}\\n${PEM_TAIL("")}\\n",`,
      "}",
    ].join("\n"),
    "high",
    "sa.json",
  );
  const rsa = pemBody();
  add("private-key", rsa, [PEM_HEAD("RSA"), rsa, rnd(64, B64), PEM_TAIL("RSA")].join("\n"), "high");
  const ossh = "b3BlbnNzaC1rZXktdjEAAAAA" + rnd(40, B64);
  add("private-key", ossh, ["Key:", PEM_HEAD("OPENSSH"), ossh, PEM_TAIL("OPENSSH")].join("\n"), "high");

  const akid = "AK" + "IA" + rnd(16, UPPER_ALNUM);
  add("aws-access-key-id", akid, `aws_access_key_id = ${akid}`, "high");
  const asecret = rnd(40, B64);
  add("aws-secret-access-key", asecret, `aws_secret_access_key = ${asecret}`, "high");

  const ghp = "gh" + "p_" + rnd(36);
  add("github-token", ghp, `export GH=${ghp}`, "high");
  const pat = "github" + "_pat_" + rnd(22) + "_" + rnd(59);
  add("github-token", pat, `token: "${pat}"`, "high");
  const glpat = "gl" + "pat-" + rnd(20, ALNUM + "_-");
  add("gitlab-token", glpat, `GITLAB=${glpat}`, "high");

  const hookPath = "T" + rnd(8, UPPER_ALNUM) + "/B" + rnd(10, UPPER_ALNUM) + "/" + rnd(24);
  add("slack-webhook", hookPath, `curl https://hooks.slack.com/services/${hookPath}`, "high");
  const xoxb = "xo" + "xb-" + rnd(12, "0123456789") + "-" + rnd(13, "0123456789") + "-" + rnd(24);
  add("slack-token", xoxb, `SLACK_BOT=${xoxb}`, "high");

  const skLive = "sk" + "_live_" + rnd(24);
  add("stripe-key", skLive, `stripe.api_key = "${skLive}"`, "high");
  const skTest = "sk" + "_test_" + rnd(24);
  add("stripe-key", skTest, `STRIPE=${skTest}`, "medium");
  const whsec = "wh" + "sec_" + rnd(32);
  add("stripe-webhook-secret", whsec, `hook: ${whsec}`, "medium");

  const ant = "sk-" + "ant-" + "api03-" + rnd(93, ALNUM + "-_") + "AA";
  add("anthropic-api-key", ant, `ANTHROPIC_API_KEY=${ant}`, "high");
  const oaiProj = "sk-" + "proj-" + rnd(48, ALNUM + "-_");
  add("openai-api-key", oaiProj, `client = OpenAI(api_key="${oaiProj}")`, "high");
  const oaiLegacy = "sk-" + rnd(20) + "T3Blbk" + "FJ" + rnd(20);
  add("openai-api-key", oaiLegacy, `key ${oaiLegacy}`, "high");

  const gkey = "AI" + "za" + rnd(35, ALNUM + "_-");
  add("google-api-key", gkey, `const MAPS = "${gkey}";`, "high");
  const npm = "np" + "m_" + rnd(36);
  add("npm-token", npm, `NPM_TOKEN=${npm}`, "high");
  const npmrc = rnd(8, HEX) + "-" + rnd(4, HEX) + "-" + rnd(4, HEX) + "-" + rnd(4, HEX) + "-" + rnd(12, HEX);
  add("npmrc-auth-token", npmrc, `//registry.npmjs.org/:_authToken=${npmrc}`, "high", ".npmrc.example");

  const cf = rnd(40, ALNUM + "_-");
  add("cloudflare-api-token", cf, `CLOUDFLARE_API_TOKEN=${cf}`, "high");

  const jwt =
    b64url(JSON.stringify({ alg: "HS256", typ: "JWT" })) +
    "." +
    b64url(JSON.stringify({ sub: rnd(12), iat: 1700000000 })) +
    "." +
    rnd(43, ALNUM + "-_");
  add("jwt", jwt, `Authorization: Bearer ${jwt}`, "medium");

  const dbPass = rnd(18);
  add("connection-string", dbPass, `DATABASE_URL=postgres://app:${dbPass}@db.internal:5432/app`, "high");
  const mongoPass = rnd(14);
  add("connection-string", mongoPass, `uri = "mongodb+srv://svc:${mongoPass}@cluster0.abc.mongodb.net/db"`, "high");

  const pw = rnd(18, ALNUM + "!@#%^&*");
  add("generic-secret-assignment", pw, `db_password = "${pw}"`, "medium");
  const tok = rnd(24);
  add("generic-secret-assignment", tok, `  client_secret: ${tok}`, "medium");

  const blob = rnd(56, B64);
  add("high-entropy-base64", blob, `blob ${blob}`, "low");
  const hex = rnd(64, HEX);
  add("high-entropy-hex", hex, `Use this token ${hex} for the staging service`, "low");
  return out;
}

describe("scanText true positives", () => {
  for (const c of cases()) {
    it(`detects ${c.rule} (${c.secret.slice(0, 4)}…)`, () => {
      const path = c.path ?? "references/notes.md";
      const { findings, suppressed } = scanText(path, `intro line\n${c.text}\n`);
      expect(suppressed).toEqual([]);
      const f = findings.find((x) => x.rule === c.rule);
      expect(f, JSON.stringify(findings)).toBeDefined();
      expect(f!.path).toBe(path);
      expect(f!.line).toBeGreaterThanOrEqual(2);
      if (c.severity) expect(f!.severity).toBe(c.severity);
      expect(f!.preview).toBe(redactSecret(c.secret));
      if (c.secret.length >= 16) expect(f!.preview).toBe(c.secret.slice(0, 4) + "…");
      // Never leak the secret.
      const json = JSON.stringify(findings);
      expect(json).not.toContain(c.secret);
      expect(json).not.toContain(c.secret.slice(4, 16));
    });
  }

  it("covers every built-in rule", () => {
    const covered = new Set(cases().map((c) => c.rule));
    for (const r of BUILTIN_RULES) expect(covered).toContain(r.id);
  });
});

describe("scanText false positives", () => {
  const negatives: [string, string][] = [
    ["AWS docs example key id", "aws_access_key_id = AK" + "IAIOSFODNN7EXAMPLE"],
    ["AWS docs example secret", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY"],
    ["xxx token", "token: gh" + "p_" + "x".repeat(36)],
    ["angle placeholder", "export GITHUB_TOKEN=<your-token>"],
    ["env interpolation", "password=${DB_PASSWORD}"],
    ["github actions secret", "token: ${{ secrets.GITHUB_TOKEN }}"],
    ["shell var", 'API_KEY="$API_KEY"'],
    ["xxx value", "api_key: xxx"],
    ["changeme", 'password: "changeme123456"'],
    ["your-api-key", "OPENAI_API_KEY=your-api-key-here"],
    ["function call", "token = get_token(user, scope)"],
    ["env lookup", 'secret = os.environ["APP_SECRET"]'],
    ["attribute ref", "password: config.database.password"],
    ["git sha", "Fixed in commit 3f786850e387550fdab836ed7e6dc881de23001b."],
    ["sha256 checksum", "sha256: " + "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"],
    ["sri integrity", 'integrity="sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC"'],
    ["data uri", '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==">'],
    ["long path", "See src/components/navigation/sidebar/SidebarItemCollapsible2.tsx for details"],
    ["placeholder conn string", "postgres://user:password@localhost:5432/db"],
    ["same user/pass", "postgres://postgres:postgres@localhost/db"],
    ["pem header only (docs)", PEM_HEAD("RSA") + "\n...\n" + PEM_TAIL("RSA")],
    ["pem placeholder", PEM_HEAD("") + "\n<your key here>\n" + PEM_TAIL("")],
    ["prose", "The password must be at least twelve characters long and include a symbol."],
    ["password field", "password_file: /etc/secrets/db-password"],
    ["slack docs webhook", "https://hooks.slack.com/services/T00000000/B00000000/" + "X".repeat(24)],
    ["token url", "token_url: https://auth.example.com/oauth/token"],
    ["uuid id", "request_id: 123e4567-e89b-12d3-a456-426614174000"],
    ["identifier values", 'lastSignificantToken = "?NonExpressionParenEnd";\nconst creds = binding.dev?.experimentalS3Credentials;'],
    ["kebab constant", 'OP_SECRET: "MF-Op-Secret",'],
    ["urn value", 'TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange",'],
    ["python attribute", "server_auth = ssl.Purpose.SERVER_AUTH.oid"],
    ["custom-scheme url", 'document_ref: "fusion://Fairview/estimates/EH-RFQ-0912_L1_PN-4471-B_R2"'],
    ["schema path", '"app.xml": "ISO-IEC29500-4_2016/shared-documentPropertiesExtended.xsd",'],
    ["base64 of prose", 'b64 = "UGF0aWVuY2UgaXMgdGhlIGtleSB0byBzdWNjZXNz"'],
    ["public certificate", ["-----BEGIN " + "CERTIFICATE-----", rnd(64, B64), rnd(64, B64), "-----END " + "CERTIFICATE-----"].join("\n")],
    [
      "jwt.io example",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
        b64url(JSON.stringify({ sub: "1234567890", name: "John Doe", iat: 1516239022 })) +
        "." + rnd(43, ALNUM + "-_"),
    ],
  ];
  for (const [name, text] of negatives) {
    it(`ignores ${name}`, () => {
      expect(scanText("SKILL.md", text).findings).toEqual([]);
    });
  }
});

describe("suppression", () => {
  it("moves findings on lines with the marker to suppressed", () => {
    const tok = "gh" + "p_" + rnd(36);
    const text = `a = "${tok}"  # ${ALLOW_SECRET_MARKER}\nb = "${tok}"\n`;
    const { findings, suppressed } = scanText("x.py", text);
    expect(findings.map((f) => f.line)).toEqual([2]);
    expect(suppressed.map((f) => f.line)).toEqual([1]);
    expect(suppressed[0]!.rule).toBe("github-token");
    expect(JSON.stringify(suppressed)).not.toContain(tok);
  });
});

describe("finding ids and redaction", () => {
  it("are stable hashes of rule+path+line", () => {
    const tok = "gh" + "p_" + rnd(36);
    const a = scanText("a.md", tok).findings[0]!;
    const b = scanText("a.md", tok).findings[0]!;
    const c = scanText("b.md", tok).findings[0]!;
    const d = scanText("a.md", "\n" + tok).findings[0]!;
    expect(a.id).toBe(b.id);
    expect(a.id).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set([a.id, c.id, d.id]).size).toBe(3);
    expect(a.id).toBe(findingId("github-token", "a.md", 1));
    // id does not depend on the secret value
    expect(scanText("a.md", "gh" + "p_" + rnd(36)).findings[0]!.id).toBe(a.id);
  });

  it("redacts to at most 4 characters", () => {
    expect(redactSecret("abcdefghijklmnop")).toBe("abcd…");
    expect(redactSecret("abcdefgh")).toBe("ab…");
    expect(redactSecret("abc")).toBe("…");
  });

  it("reports one finding per span (no duplicate generic/entropy hits)", () => {
    const tok = "gh" + "p_" + rnd(36);
    const { findings } = scanText("a.env.example", `GITHUB_TOKEN="${tok}"`);
    expect(findings.map((f) => f.rule)).toEqual(["github-token"]);
  });
});

describe("scanFiles", () => {
  it("scans bytes and text, skips images and binaries, sorts results", () => {
    const tok = "np" + "m_" + rnd(36);
    const { findings } = scanFiles([
      { path: "z.md", text: tok },
      { path: "a.md", data: enc.encode(`\n${tok}`) },
      { path: "img.png", data: enc.encode(tok), kind: "image" },
      { path: "bin.dat", data: new Uint8Array([0, ...enc.encode(tok)]) },
    ]);
    expect(findings.map((f) => `${f.path}:${f.line}`)).toEqual(["a.md:2", "z.md:1"]);
  });

  it("supports extra patterns", () => {
    const patterns = parseExtraSecretPatterns(
      JSON.stringify([{ id: "acme-token", regex: "\\b(acme_[a-z0-9]{24})\\b", description: "ACME internal token" }]),
    );
    const tok = "acme" + "_" + rnd(24, "abcdefghijklmnopqrstuvwxyz0123456789");
    const { findings } = scanFiles([{ path: "a.md", text: `use ${tok}` }], { extraPatterns: patterns });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ rule: "custom:acme-token", severity: "high", description: "ACME internal token" });
    expect(findings[0]!.preview).toBe("acme…");
  });

  it("validates EXTRA_SECRET_PATTERNS", () => {
    expect(parseExtraSecretPatterns(undefined)).toEqual([]);
    expect(parseExtraSecretPatterns("  ")).toEqual([]);
    expect(() => parseExtraSecretPatterns("{")).toThrow(/JSON/);
    expect(() => parseExtraSecretPatterns("{}")).toThrow(/array/);
    expect(() => parseExtraSecretPatterns('[{"id":"x","regex":"(","description":"d"}]')).toThrow(/invalid/);
    expect(() => parseExtraSecretPatterns('[{"id":"x y","regex":"a","description":"d"}]')).toThrow(/id/);
  });
});

describe("scanner performance (linear in input size)", () => {
  const MiB = 1 << 20;
  /** Builds a single line of exactly 1 MiB by repeating `unit(i)`. */
  const line = (unit: (i: number) => string) => {
    const parts: string[] = [];
    let n = 0;
    for (let i = 0; n < MiB; i++) {
      const u = unit(i);
      parts.push(u);
      n += u.length;
    }
    return parts.join("").slice(0, MiB);
  };
  const timed = (text: string) => {
    const t0 = performance.now();
    const result = scanText("big.js", text);
    return { ms: performance.now() - t0, result };
  };
  // ~1 s budget per the integration requirement; these run in ~20–300 ms locally.
  const BUDGET_MS = 1000;

  it("scans a 1 MiB line of 'a' in under 1 s", () => {
    const { ms, result } = timed("a".repeat(MiB));
    expect(result.findings).toEqual([]);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("scans a 1 MiB minified-JS-like line in under 1 s", () => {
    const text = line(
      (i) =>
        `function f${i}(a,b){var c=a.map(function(d){return d*${i}+b["k${i}"]});` +
        `return c.filter(Boolean).join("${rnd(6)}")};var t${i}={password:p${i},token:x.y${i},id:"${rnd(8, HEX)}"};`,
    );
    expect(text).toHaveLength(MiB);
    const { ms } = timed(text);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  // Inputs that made the old patterns quadratic or worse (the generic
  // assignment key and the JWT segments backtracked from every offset).
  it.each([
    ["repeated keyword", "password"],
    ["repeated keyword with separators", "cf_token-"],
    ["repeated JWT prefix", "eyJ-"],
    ["repeated PEM header", "-----BEGIN " + "PRIVATE" + " KEY----- "],
    ["repeated unterminated quoted assignment", 'secret="' + "x".repeat(20) + "'"],
  ])("scans a 1 MiB line of %s in under 1 s", (_name, unit) => {
    const { ms } = timed(line(() => unit));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("scans a 1 MiB line dense with high-entropy tokens in under 1 s", () => {
    const { ms, result } = timed(line(() => `x="${rnd(44, B64)}";`));
    expect(result.findings.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("scans a 1 MiB file of many short lines in under 1 s", () => {
    const text = Array.from({ length: 20000 }, (_, i) => `const v${i} = "${rnd(40, ALNUM)}"; // ${i}`).join("\n");
    const { ms } = timed(text);
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});
