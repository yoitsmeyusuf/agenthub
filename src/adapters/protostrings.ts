const MIN_TIMESTAMP_SEC = 1_577_836_800n; // 2020-01-01T00:00:00Z
const MAX_TIMESTAMP_SEC = 4_102_444_800n; // 2100-01-01T00:00:00Z
const MAX_NANOS = 999_999_999n;
const MAX_FIELD_NUM = 536_870_911n;
const MAX_DEPTH = 32;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface ProtoExtractResult {
  ts?: number;
  strings: string[];
}

interface ProtoField {
  fieldNum: number;
  wireType: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, pos: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i++]!;
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value, next: i };
    }
    shift += 7n;
    if (shift > 63n) return null;
  }
  return null;
}

function parseMessage(buf: Uint8Array): { fields: ProtoField[]; complete: boolean } {
  const fields: ProtoField[] = [];
  let pos = 0;

  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (!tagRes) return { fields, complete: false };
    pos = tagRes.next;

    const tag = tagRes.value;
    const wireType = Number(tag & 0x7n);
    const fieldNumBig = tag >> 3n;
    if (fieldNumBig < 1n || fieldNumBig > MAX_FIELD_NUM) {
      return { fields, complete: false };
    }
    const fieldNum = Number(fieldNumBig);

    if (wireType === 0) {
      const valRes = readVarint(buf, pos);
      if (!valRes) return { fields, complete: false };
      pos = valRes.next;
      fields.push({ fieldNum, wireType, varint: valRes.value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return { fields, complete: false };
      pos += 8;
      fields.push({ fieldNum, wireType });
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, pos);
      if (!lenRes) return { fields, complete: false };
      pos = lenRes.next;
      const remaining = BigInt(buf.length - pos);
      if (lenRes.value < 0n || lenRes.value > remaining) {
        return { fields, complete: false };
      }
      const len = Number(lenRes.value);
      fields.push({ fieldNum, wireType, bytes: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return { fields, complete: false };
      pos += 4;
      fields.push({ fieldNum, wireType });
    } else {
      return { fields, complete: false };
    }
  }

  return { fields, complete: fields.length > 0 };
}

function tryTimestamp(fields: ProtoField[]): number | undefined {
  if (fields.length === 0 || fields.length > 2) return undefined;
  let seconds: bigint | undefined;
  let nanos = 0n;
  let seenNanos = false;

  for (const f of fields) {
    if (f.wireType !== 0 || f.varint === undefined) return undefined;
    if (f.fieldNum === 1 && seconds === undefined) {
      if (f.varint < MIN_TIMESTAMP_SEC || f.varint > MAX_TIMESTAMP_SEC) return undefined;
      seconds = f.varint;
    } else if (f.fieldNum === 2 && !seenNanos) {
      if (f.varint < 0n || f.varint > MAX_NANOS) return undefined;
      nanos = f.varint;
      seenNanos = true;
    } else {
      return undefined;
    }
  }

  if (seconds === undefined) return undefined;
  return Number(seconds) * 1000 + Number(nanos / 1_000_000n);
}

function decodePrintableUtf8(buf: Uint8Array): string | undefined {
  if (buf.length < 4) return undefined;
  let text: string;
  try {
    text = utf8Decoder.decode(buf);
  } catch {
    return undefined;
  }

  let total = 0;
  let printable = 0;
  for (const ch of text) {
    total++;
    const cp = ch.codePointAt(0)!;
    if (
      cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0d ||
      (cp >= 0x20 && cp <= 0x7e) ||
      (cp >= 0xa0 && cp !== 0xfffd)
    ) {
      printable++;
    }
  }

  if (total < 4) return undefined;
  if (printable / total < 0.9) return undefined;
  return text;
}

function walk(fields: ProtoField[], out: ProtoExtractResult, depth: number): void {
  if (depth > MAX_DEPTH) return;

  const ts = tryTimestamp(fields);
  if (ts !== undefined) {
    if (out.ts === undefined) out.ts = ts;
    return;
  }

  for (const f of fields) {
    if (f.wireType !== 2 || !f.bytes || f.bytes.length === 0) continue;
    const sub = parseMessage(f.bytes);
    if (sub.complete) {
      const prevTs = out.ts;
      const prevLen = out.strings.length;
      walk(sub.fields, out, depth + 1);
      // Fallback when printable UTF-8 text happens to parse as non-string protobuf tags (e.g. "assistant").
      if (out.ts === prevTs && out.strings.length === prevLen) {
        const str = decodePrintableUtf8(f.bytes);
        if (str !== undefined) out.strings.push(str);
      }
    } else {
      const str = decodePrintableUtf8(f.bytes);
      if (str !== undefined) out.strings.push(str);
    }
  }
}

/** Extracts UTF-8 strings and the first Timestamp-shaped value from a schemaless protobuf buffer. */
export function extractProtoStrings(buf: Uint8Array): ProtoExtractResult {
  const out: ProtoExtractResult = { strings: [] };
  if (buf.length === 0) return out;
  const parsed = parseMessage(buf);
  if (parsed.fields.length > 0) {
    walk(parsed.fields, out, 0);
  }
  return out;
}
