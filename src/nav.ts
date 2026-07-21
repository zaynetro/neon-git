// Path navigation for the read-only repo browser (Demo 2).
//
// Walks ref -> commit -> tree -> ... -> {tree entries | blob} using direct
// Postgres point-lookups on the (repo_id, oid) primary key. Cost is O(path
// depth); no memfs, no pack machinery. Reuses Demo 1's objects/refs tables.

import { Buffer } from "node:buffer";
import * as store from "./store.js";
import { parseTree, commitTree, TreeEntry } from "./gitobj.js";

export type LoadResult =
  | { kind: "tree"; entries: TreeEntry[] }
  // `data` is null only when loaded with { skipBlobData: true } (the image
  // path, which needs `size` but not the bytes — avoids a wasted S3 GET).
  | { kind: "blob"; name: string; size: number; data: Buffer | null }
  | { kind: "not-found"; reason: string };

// Resolve the repo's default branch short-name (e.g. "main"), or null if the
// repo has no heads. Prefers the HEAD symref, else the first head ref.
export async function defaultBranch(repo: string): Promise<string | null> {
  const sym = await store.getHeadSymbolic(repo);
  if (sym) return sym.replace(/^refs\/heads\//, "");
  const refs = await store.getRefs(repo);
  const head = refs.find((r) => r.oid && r.name.startsWith("refs/heads/"));
  return head ? head.name.replace(/^refs\/heads\//, "") : null;
}

// Resolve a single-segment ref (branch short-name, tag, or raw 40-hex oid) to a
// commit oid. Returns null if it cannot be resolved.
export async function resolveRef(repo: string, ref: string): Promise<string | null> {
  const head = await store.getRef(repo, `refs/heads/${ref}`);
  if (head?.oid) return head.oid;
  const tag = await store.getRef(repo, `refs/tags/${ref}`);
  if (tag?.oid) return tag.oid;
  if (/^[0-9a-f]{40}$/.test(ref)) {
    const obj = await store.getObject(repo, ref);
    if (obj && obj.type === "commit") return ref;
  }
  return null;
}

// Walk `parts` from the commit pointed at by `ref`. Each non-final part must be
// a directory; the final part may be a tree or a blob. An empty `parts` returns
// the root tree.
export async function loadPath(
  repo: string,
  ref: string,
  parts: string[],
  opts: { skipBlobData?: boolean } = {},
): Promise<LoadResult> {
  const commitOid = await resolveRef(repo, ref);
  if (!commitOid) return { kind: "not-found", reason: "ref" };

  const commit = await store.getObject(repo, commitOid);
  if (!commit || commit.type !== "commit") return { kind: "not-found", reason: "commit" };

  const rootTreeOid = commitTree(commit.data);
  if (!rootTreeOid) return { kind: "not-found", reason: "tree" };

  let treeOid = rootTreeOid;
  for (let idx = 0; idx < parts.length; idx++) {
    const treeObj = await store.getObject(repo, treeOid);
    if (!treeObj || treeObj.type !== "tree") return { kind: "not-found", reason: "tree" };

    const entry = parseTree(treeObj.data).find((e) => e.name === parts[idx]);
    if (!entry) return { kind: "not-found", reason: "path" };

    if (entry.type === "tree") {
      treeOid = entry.oid;
      continue;
    }

    // A blob or submodule must be the final path segment.
    if (idx !== parts.length - 1) return { kind: "not-found", reason: "path" };
    if (entry.type === "commit") {
      // Submodule pointer: no object stored locally, just show it as text.
      const data = Buffer.from(`Subproject commit ${entry.oid}\n`, "utf8");
      return { kind: "blob", name: parts[idx], size: data.length, data };
    }
    // For an image view we only need the size; skip the S3 byte fetch and let
    // the browser pull the bytes once via the raw route.
    if (opts.skipBlobData) {
      const meta = await store.getObjectMeta(repo, entry.oid);
      if (!meta || meta.type !== "blob") return { kind: "not-found", reason: "blob" };
      return { kind: "blob", name: parts[idx], size: meta.size, data: null };
    }
    const blob = await store.getObject(repo, entry.oid);
    if (!blob || blob.type !== "blob") return { kind: "not-found", reason: "blob" };
    return { kind: "blob", name: parts[idx], size: blob.size, data: blob.data };
  }

  const treeObj = await store.getObject(repo, treeOid);
  if (!treeObj || treeObj.type !== "tree") return { kind: "not-found", reason: "tree" };
  return { kind: "tree", entries: parseTree(treeObj.data) };
}
