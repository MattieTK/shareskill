/**
 * Minimal POSIX ustar reader/writer.
 *
 * The reader understands what real-world `tar` implementations emit:
 * - POSIX ustar (name + 155-byte prefix)
 * - pax extended headers (`x`, and Solaris `X`) for long paths / sizes, and
 *   pax global headers (`g`, ignored)
 * - GNU long name / long link entries (`L` / `K`) and the old GNU magic
 * - base-256 encoded numeric fields
 *
 * It does not apply any policy (symlinks etc. are returned as-is); see
 * `unpackBundle` for the bundle rules.
 */
import { concatBytes, utf8Decode, utf8Encode } from "../util/bytes.ts";
import { BundleError } from "./errors.ts";

const BLOCK = 512;

export type TarEntryType =
  | "file"
  | "directory"
  | "symlink"
  | "hardlink"
  | "char-device"
  | "block-device"
  | "fifo"
  | "unsupported";

export interface TarEntry {
  /** Path exactly as recorded (after applying pax/GNU long names), not normalized. */
  path: string;
  type: TarEntryType;
  /** Raw typeflag character ("0" for a NUL typeflag). */
  typeflag: string;
  mode: number;
  size: number;
  linkname: string;
  data: Uint8Array;
}

export interface TarWriteEntry {
  path: string;
  data: Uint8Array;
  /** Permission bits, e.g. 0o644 or 0o755. */
  mode: number;
}

function tarError(message: string): BundleError {
  return BundleError.single("bundle_tar_invalid", `Invalid tar archive: ${message}`);
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

function readString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buf[end] !== 0) end++;
  return utf8Decode(buf.subarray(offset, end));
}

function readNumber(buf: Uint8Array, offset: number, length: number, field: string): number {
  const first = buf[offset]!;
  if (first & 0x80) {
    // GNU base-256 encoding. 0xff marks a negative number.
    if (first === 0xff) throw tarError(`negative ${field}`);
    let value = first & 0x7f;
    for (let i = 1; i < length; i++) {
      value = value * 256 + buf[offset + i]!;
      if (value > Number.MAX_SAFE_INTEGER) throw tarError(`${field} is too large`);
    }
    return value;
  }
  let text = "";
  for (let i = offset; i < offset + length; i++) {
    const c = buf[i]!;
    if (c === 0) break;
    text += String.fromCharCode(c);
  }
  text = text.trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw tarError(`malformed ${field} field`);
  return parseInt(text, 8);
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = offset; i < offset + BLOCK; i++) if (buf[i] !== 0) return false;
  return true;
}

function verifyChecksum(buf: Uint8Array, offset: number): boolean {
  const stored = readNumber(buf, offset + 148, 8, "checksum");
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : buf[offset + i]!;
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  return stored === unsigned || stored === signed;
}

/** Parses pax extended header records: "<len> <key>=<value>\n". */
export function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < data.length) {
    if (data[pos] === 0) break; // padding
    let sp = pos;
    while (sp < data.length && data[sp] !== 0x20) sp++;
    const lenText = utf8Decode(data.subarray(pos, sp));
    if (!/^[0-9]+$/.test(lenText)) throw tarError("malformed pax header record length");
    const len = parseInt(lenText, 10);
    if (len <= 0 || pos + len > data.length) throw tarError("pax header record exceeds header size");
    const record = data.subarray(sp + 1, pos + len);
    if (record[record.length - 1] !== 0x0a) throw tarError("pax header record is not newline-terminated");
    const text = utf8Decode(record.subarray(0, record.length - 1));
    const eq = text.indexOf("=");
    if (eq <= 0) throw tarError("malformed pax header record");
    out[text.slice(0, eq)] = text.slice(eq + 1);
    pos += len;
  }
  return out;
}

function entryType(typeflag: string): TarEntryType {
  switch (typeflag) {
    case "0":
    case "7": // contiguous file
      return "file";
    case "5":
      return "directory";
    case "1":
      return "hardlink";
    case "2":
      return "symlink";
    case "3":
      return "char-device";
    case "4":
      return "block-device";
    case "6":
      return "fifo";
    default:
      return "unsupported";
  }
}

/**
 * Reads all entries of an uncompressed tar archive. Metadata entries (pax
 * `x`/`g`/`X`, GNU `L`/`K`) are consumed and applied, not returned.
 * Throws `BundleError` (`bundle_tar_invalid`) on malformed input.
 */
export function readTar(buf: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  let longLink: string | null = null;

  while (offset + BLOCK <= buf.length) {
    if (isZeroBlock(buf, offset)) break; // end-of-archive marker
    if (!verifyChecksum(buf, offset)) throw tarError(`header checksum mismatch at byte ${offset}`);

    const rawFlag = buf[offset + 156]!;
    const typeflag = rawFlag === 0 ? "0" : String.fromCharCode(rawFlag);
    const magic = readString(buf, offset + 257, 6);
    const version = readString(buf, offset + 263, 2);
    let name = readString(buf, offset + 0, 100);
    // Only POSIX ustar uses the prefix field; old GNU format stores times there.
    if (magic === "ustar" && version !== " ") {
      const prefix = readString(buf, offset + 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const isMeta = typeflag === "x" || typeflag === "X" || typeflag === "g" || typeflag === "L" || typeflag === "K";
    let size = readNumber(buf, offset + 124, 12, "size");
    if (!isMeta && pax.size !== undefined) {
      if (!/^[0-9]+$/.test(pax.size)) throw tarError("malformed pax size");
      size = parseInt(pax.size, 10);
    }
    const mode = readNumber(buf, offset + 100, 8, "mode");
    const headerLinkname = readString(buf, offset + 157, 100);

    offset += BLOCK;
    const end = offset + size;
    if (end > buf.length) throw tarError(`entry "${name}" is truncated`);
    const data = buf.subarray(offset, end);
    offset += Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === "x" || typeflag === "X") {
      pax = { ...pax, ...parsePaxRecords(data) };
      continue;
    }
    if (typeflag === "g") {
      parsePaxRecords(data); // validate, but global attributes are ignored
      continue;
    }
    if (typeflag === "L") {
      longName = readString(data, 0, data.length);
      continue;
    }
    if (typeflag === "K") {
      longLink = readString(data, 0, data.length);
      continue;
    }

    entries.push({
      path: pax.path ?? longName ?? name,
      type: entryType(typeflag),
      typeflag,
      mode: mode & 0o7777,
      size,
      linkname: pax.linkpath ?? longLink ?? headerLinkname,
      data,
    });
    pax = {};
    longName = null;
    longLink = null;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

function writeString(buf: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = utf8Encode(value);
  if (bytes.length > length) throw new Error(`tar field overflow: "${value}"`);
  buf.set(bytes, offset);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  // length-1 octal digits followed by NUL.
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1) throw new Error(`tar numeric field overflow: ${value}`);
  writeString(buf, offset, length, text);
}

function isAscii(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text);
}

/** Splits a path into ustar (prefix, name), or returns null if it does not fit. */
function splitUstarPath(path: string): { prefix: string; name: string } | null {
  if (!isAscii(path)) return null;
  if (path.length <= 100) return { prefix: "", name: path };
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== "/") continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (prefix.length <= 155 && name.length > 0 && name.length <= 100) return { prefix, name };
    if (name.length > 100) break;
  }
  return null;
}

function header(opts: {
  name: string;
  prefix: string;
  mode: number;
  size: number;
  typeflag: string;
}): Uint8Array {
  const h = new Uint8Array(BLOCK);
  writeString(h, 0, 100, opts.name);
  writeOctal(h, 100, 8, opts.mode);
  writeOctal(h, 108, 8, 0); // uid
  writeOctal(h, 116, 8, 0); // gid
  writeOctal(h, 124, 12, opts.size);
  writeOctal(h, 136, 12, 0); // mtime
  h.fill(0x20, 148, 156); // checksum placeholder
  h[156] = opts.typeflag.charCodeAt(0);
  writeString(h, 257, 6, "ustar"); // "ustar\0"
  writeString(h, 263, 2, "00");
  writeOctal(h, 329, 8, 0); // devmajor
  writeOctal(h, 337, 8, 0); // devminor
  writeString(h, 345, 155, opts.prefix);
  let sum = 0;
  for (const b of h) sum += b;
  writeString(h, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLen = utf8Encode(body).length;
  let len = bodyLen + String(bodyLen).length;
  if (String(len).length !== String(len - bodyLen).length) len = bodyLen + String(len).length;
  return `${len}${body}`;
}

function padding(size: number): Uint8Array {
  const rem = size % BLOCK;
  return new Uint8Array(rem === 0 ? 0 : BLOCK - rem);
}

/**
 * Writes an uncompressed ustar archive. Entries are written in the given order
 * with uid/gid/mtime 0 and empty user/group names. Paths that do not fit the
 * ustar name/prefix fields (or are not ASCII) get a pax `path` record.
 */
export function writeTar(entries: readonly TarWriteEntry[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const split = splitUstarPath(entry.path);
    let ustar = split;
    if (!split) {
      const rec = utf8Encode(paxRecord("path", entry.path));
      const base = entry.path.split("/").pop() ?? "file";
      const shortName = `PaxHeader/${isAscii(base) ? base.slice(0, 80) : "file"}`;
      parts.push(header({ name: shortName, prefix: "", mode: 0o644, size: rec.length, typeflag: "x" }));
      parts.push(rec, padding(rec.length));
      const fallback = isAscii(base) ? base.slice(-100) : "file";
      ustar = { prefix: "", name: fallback };
    }
    parts.push(
      header({
        name: ustar!.name,
        prefix: ustar!.prefix,
        mode: entry.mode & 0o7777,
        size: entry.data.length,
        typeflag: "0",
      }),
    );
    parts.push(entry.data, padding(entry.data.length));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return concatBytes(parts);
}
