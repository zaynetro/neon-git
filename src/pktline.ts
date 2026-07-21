// pkt-line framing for the git smart-HTTP protocol.
//
// A pkt-line is a 4-byte hex length prefix (which INCLUDES the 4 length bytes)
// followed by the payload. Special lengths:
//   0000 = flush packet
//   0001 = delimiter packet (protocol v2)
//   0002 = response-end packet
// Cribbed from isomorphic-git's GitPktLine semantics.

import { Buffer } from "node:buffer";

export const FLUSH = Buffer.from("0000", "ascii");
export const DELIM = Buffer.from("0001", "ascii");

// Encode a single pkt-line. Accepts a string or Buffer payload.
export function encode(line: string | Buffer): Buffer {
  const payload = typeof line === "string" ? Buffer.from(line, "utf8") : line;
  const length = payload.length + 4;
  if (length > 0xffff) throw new Error(`pkt-line too long: ${length}`);
  const prefix = Buffer.from(length.toString(16).padStart(4, "0"), "ascii");
  return Buffer.concat([prefix, payload]);
}

export type ParsedLine =
  | { type: "flush" }
  | { type: "delim" }
  | { type: "response-end" }
  | { type: "data"; data: Buffer };

// Parse a buffer of concatenated pkt-lines. Returns the parsed lines plus the
// byte offset where parsing stopped (the start of any raw trailing bytes, e.g.
// the PACK stream after a flush).
export function parse(buffer: Buffer): { lines: ParsedLine[]; rest: number } {
  const lines: ParsedLine[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const lenHex = buffer.toString("ascii", offset, offset + 4);
    const len = parseInt(lenHex, 16);
    if (Number.isNaN(len)) break;
    if (len === 0) {
      lines.push({ type: "flush" });
      offset += 4;
      continue;
    }
    if (len === 1) {
      lines.push({ type: "delim" });
      offset += 4;
      continue;
    }
    if (len === 2) {
      lines.push({ type: "response-end" });
      offset += 4;
      continue;
    }
    if (offset + len > buffer.length) break; // incomplete
    const data = buffer.subarray(offset + 4, offset + len);
    lines.push({ type: "data", data });
    offset += len;
  }
  return { lines, rest: offset };
}
