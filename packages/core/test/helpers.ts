/** Test helpers: deterministic random strings and raw tar construction. */
import { gzip } from "../src/bundle/gzip.ts";

export const enc = new TextEncoder();
export const dec = new TextDecoder();

/** Deterministic PRNG (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const UPPER_ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export const HEX = "0123456789abcdef";
export const B64 = ALNUM + "+/";

let seedCounter = 1;
/** Random string from an alphabet; each call uses a fresh deterministic seed. */
export function rnd(length: number, alphabet = ALNUM, seed = seedCounter++): string {
  const r = prng(seed * 7919);
  let s = "";
  for (let i = 0; i < length; i++) s += alphabet[Math.floor(r() * alphabet.length)];
  return s;
}

export interface RawEntry {
  name: string;
  typeflag?: string;
  data?: Uint8Array | string;
  linkname?: string;
  mode?: number;
  prefix?: string;
  /** Override magic+version (8 bytes) e.g. "ustar  \0" for old GNU. */
  magic?: string;
  /** Corrupt the checksum. */
  badChecksum?: boolean;
  /** Override the size field. */
  size?: number;
}

function put(h: Uint8Array, off: number, s: string) {
  h.set(enc.encode(s), off);
}

function octal(n: number, len: number): string {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

/** Builds an uncompressed tar with arbitrary (possibly malicious) headers. */
export function rawTar(entries: RawEntry[], { terminate = true } = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const data = typeof e.data === "string" ? enc.encode(e.data) : (e.data ?? new Uint8Array(0));
    const h = new Uint8Array(512);
    put(h, 0, e.name);
    put(h, 100, octal(e.mode ?? 0o644, 8));
    put(h, 108, octal(0, 8));
    put(h, 116, octal(0, 8));
    put(h, 124, octal(e.size ?? data.length, 12));
    put(h, 136, octal(0, 12));
    h.fill(0x20, 148, 156);
    put(h, 156, e.typeflag ?? "0");
    put(h, 157, e.linkname ?? "");
    put(h, 257, e.magic ?? "ustar\u000000");
    put(h, 345, e.prefix ?? "");
    let sum = 0;
    for (const b of h) sum += b;
    if (e.badChecksum) sum += 1;
    put(h, 148, sum.toString(8).padStart(6, "0") + "\0 ");
    parts.push(h, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  if (terminate) parts.push(new Uint8Array(1024));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export async function rawTgz(entries: RawEntry[], opts?: { terminate?: boolean }): Promise<Uint8Array> {
  return gzip(rawTar(entries, opts));
}

export function paxData(records: Record<string, string>): string {
  let out = "";
  for (const [k, v] of Object.entries(records)) {
    const body = ` ${k}=${v}\n`;
    let len = enc.encode(body).length;
    len += String(len + String(len).length).length;
    out += `${len}${body}`;
  }
  return out;
}

export const SKILL_MD = `---
name: demo-skill
description: Demonstrates the bundle format. Use when testing skillshare bundles.
---

# Demo

See [the reference](references/REFERENCE.md).
`;

export const PNG_1PX = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
