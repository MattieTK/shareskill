import { concatBytes, toArrayBufferView } from "../util/bytes.ts";
import { BundleError } from "./errors.ts";

async function readAll(
  readable: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimit: () => Error,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw onLimit();
    }
    chunks.push(value);
  }
  return concatBytes(chunks, total);
}

function pipe(
  bytes: Uint8Array,
  transform: { writable: WritableStream<Uint8Array<ArrayBuffer>>; readable: ReadableStream<Uint8Array> },
): ReadableStream<Uint8Array> {
  const writer = transform.writable.getWriter();
  // Errors surface on the readable side; swallow them here to avoid unhandled rejections.
  writer
    .write(toArrayBufferView(bytes))
    .then(() => writer.close())
    .catch(() => {});
  return transform.readable;
}

/** gzip-compresses bytes with `CompressionStream`. */
export async function gzip(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const stream = pipe(bytes, new CompressionStream("gzip"));
  return readAll(stream, Number.POSITIVE_INFINITY, () => new Error("unreachable"));
}

export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Decompresses gzip bytes with `DecompressionStream`, aborting as soon as the
 * output exceeds `maxOutputBytes` (zip-bomb protection).
 * Throws `BundleError` (`bundle_not_gzip`, `bundle_gzip_invalid`, `bundle_too_large_uncompressed`).
 */
export async function gunzip(
  bytes: Uint8Array,
  maxOutputBytes: number = Number.POSITIVE_INFINITY,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isGzip(bytes)) {
    throw BundleError.single("bundle_not_gzip", "Bundle is not gzip-compressed (expected a .tar.gz file)");
  }
  const stream = pipe(bytes, new DecompressionStream("gzip"));
  try {
    return await readAll(stream, maxOutputBytes, () =>
      BundleError.single(
        "bundle_too_large_uncompressed",
        `Bundle expands to more than ${maxOutputBytes} bytes when decompressed`,
      ),
    );
  } catch (err) {
    if (err instanceof BundleError) throw err;
    throw BundleError.single(
      "bundle_gzip_invalid",
      `Bundle is not valid gzip data: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
