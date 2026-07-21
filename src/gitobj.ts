// Parsers for raw git object payloads, for the read-only repo browser (Demo 2).
//
// IMPORTANT: in this server, `objects.data` holds the object *content* only —
// no `<type> <size>\0` header and no zlib compression (Demo 1 stores the result
// of isomorphic-git `readObject({format:"content"})`, with the type in its own
// column). So these parsers operate directly on `store.getObject().data`; there
// is nothing to inflate or to split on the first NUL.

import { Buffer } from "node:buffer";

export type EntryType = "tree" | "blob" | "commit";

export type TreeEntry = {
  mode: string;
  name: string;
  oid: string;
  type: EntryType; // "commit" == gitlink/submodule
};

// Map a tree entry mode to a high-level type. Directory mode is `40000`
// (un-padded), submodule/gitlink is `160000`; everything else (100644, 100755,
// 120000 symlink) is a blob.
function modeToType(mode: string): EntryType {
  if (mode === "40000" || mode === "040000") return "tree";
  if (mode === "160000") return "commit";
  return "blob";
}

// Parse a tree object payload. The format is a flat sequence of entries, each:
//   <mode_ascii> <name>\0<20 raw SHA-1 bytes>
// with no length prefix. This MUST be parsed with a byte cursor, never split on
// strings: filenames may contain spaces (the mode ends at the FIRST space, the
// name at the NUL) and the 20-byte SHA can itself contain 0x20 / 0x00 bytes.
export function parseTree(buf: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i); // space terminates the mode
    if (sp === -1) break;
    const mode = buf.toString("ascii", i, sp);

    const nul = buf.indexOf(0x00, sp + 1); // NUL terminates the name
    if (nul === -1) break;
    const name = buf.toString("utf8", sp + 1, nul);

    const shaStart = nul + 1;
    if (shaStart + 20 > buf.length) break; // truncated entry
    const oid = buf.toString("hex", shaStart, shaStart + 20);

    entries.push({ mode, name, oid, type: modeToType(mode) });
    i = shaStart + 20;
  }
  return entries;
}

// Extract the root tree oid from a commit object payload. The header is a block
// of `key value` lines terminated by a blank line; `tree <40hex>` is the first
// line. We scan within the header block only (not a blind slice) so a commit
// message body that happens to start with "tree " can never be mistaken for it.
export function commitTree(buf: Buffer): string | null {
  const text = buf.toString("utf8");
  const headerEnd = text.indexOf("\n\n");
  const header = headerEnd === -1 ? text : text.slice(0, headerEnd);
  for (const line of header.split("\n")) {
    if (line.startsWith("tree ")) {
      const oid = line.slice(5).trim();
      return /^[0-9a-f]{40}$/.test(oid) ? oid : null;
    }
  }
  return null;
}
