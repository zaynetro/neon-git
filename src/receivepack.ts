// git-receive-pack (push) handling.
//
// Flow:
//  1. Parse leading ref-update commands (pkt-lines) terminated by a flush,
//     then the raw PACK bytes follow.
//  2. Hydrate a memfs `.git`, write the pack, indexPack it (resolves deltas).
//  3. readObject each delivered oid -> store as loose rows in Postgres.
//  4. Apply ref updates with casRef; set HEAD symref to the pushed branch.
//  5. Respond with a pkt-line report-status.

import git from "isomorphic-git";
import { Buffer } from "node:buffer";
import { parse, encode, FLUSH } from "./pktline.js";
import { makeMemgit, GITDIR } from "./gitdir.js";
import * as store from "./store.js";

const ZERO_OID = "0000000000000000000000000000000000000000";

export type RefCommand = {
  oldOid: string;
  newOid: string;
  ref: string;
};

const AGENT = "neon-git/0.1";

// Build the receive-pack advertisement (GET info/refs).
export async function advertiseReceivePack(repo: string): Promise<Buffer> {
  await store.bootstrap();
  const refs = await store.getRefs(repo);
  const branchRefs = refs.filter((r) => r.oid && r.name.startsWith("refs/"));

  const caps = `report-status delete-refs agent=${AGENT}`;
  const out: Buffer[] = [];
  out.push(encode("# service=git-receive-pack\n"));
  out.push(FLUSH);

  if (branchRefs.length === 0) {
    // Empty repo: advertise the zero-oid capabilities line.
    out.push(encode(`${ZERO_OID} capabilities^{}\0${caps}\n`));
  } else {
    let first = true;
    for (const r of branchRefs) {
      if (first) {
        out.push(encode(`${r.oid} ${r.name}\0${caps}\n`));
        first = false;
      } else {
        out.push(encode(`${r.oid} ${r.name}\n`));
      }
    }
  }
  out.push(FLUSH);
  return Buffer.concat(out);
}

// Parse the request body into ref commands plus the raw pack bytes.
export function parseReceiveBody(body: Buffer): {
  commands: RefCommand[];
  pack: Buffer | null;
} {
  const { lines, rest } = parse(body);
  const commands: RefCommand[] = [];
  for (const line of lines) {
    if (line.type === "flush") break;
    if (line.type !== "data") continue;
    // First command line carries capabilities after a NUL.
    let text = line.data.toString("utf8");
    const nul = text.indexOf("\0");
    if (nul !== -1) text = text.slice(0, nul);
    text = text.replace(/\n$/, "");
    const parts = text.split(" ");
    if (parts.length >= 3) {
      commands.push({ oldOid: parts[0], newOid: parts[1], ref: parts[2] });
    }
  }
  const pack = rest < body.length ? body.subarray(rest) : null;
  return { commands, pack };
}

export async function receivePack(repo: string, body: Buffer): Promise<Buffer> {
  await store.bootstrap();
  const { commands, pack } = parseReceiveBody(body);

  // Determine default branch for HEAD from the first non-delete command.
  const created = commands.find((c) => c.newOid !== ZERO_OID);
  const branch = created?.ref ?? "refs/heads/main";

  const mg = await makeMemgit(branch.replace(/^refs\/heads\//, "") || "main");

  // Unpack the pack (resolve deltas) and persist objects. Any failure here is a
  // pack-level failure: report it as `unpack <error>` rather than letting the
  // handler 500, so a real git client sees a well-formed report-status.
  let unpackError: string | null = null;
  if (pack && pack.length > 0 && pack.subarray(0, 4).toString("ascii") === "PACK") {
    try {
      const packPath = `${GITDIR}/objects/pack/incoming.pack`;
      await mg.fs.writeFile(packPath, pack);
      // filepath is resolved relative to `dir`, so pass the path relative to dir.
      const { oids } = await git.indexPack({
        fs: mg.fs,
        dir: mg.dir,
        gitdir: mg.gitdir,
        filepath: ".git/objects/pack/incoming.pack",
        cache: mg.cache,
      });

      for (const oid of oids) {
        // Defense in depth: the oid becomes a Postgres PK and (for offloaded
        // blobs) an S3 key. indexPack derives oids from object content, so they
        // should always be 40-hex SHA-1 — assert it before trusting it as a key.
        if (!store.isValidOid(oid)) {
          throw new Error(`pack contained a non-sha1 oid: ${JSON.stringify(oid)}`);
        }
        const obj = await git.readObject({
          fs: mg.fs,
          dir: mg.dir,
          gitdir: mg.gitdir,
          oid,
          format: "content",
          cache: mg.cache,
        });
        const data = Buffer.from(obj.object as Uint8Array);
        await store.putObject(repo, oid, obj.type as string, data.length, data);
      }
    } catch (e) {
      unpackError = e instanceof Error ? e.message : String(e);
    }
  }

  // Apply ref updates only if the pack unpacked cleanly; otherwise reject all.
  const results: { ref: string; ok: boolean; msg?: string }[] = [];
  for (const cmd of commands) {
    if (unpackError) {
      results.push({ ref: cmd.ref, ok: false, msg: "unpack failed" });
      continue;
    }
    try {
      const ok = await store.casRef(repo, cmd.ref, cmd.oldOid, cmd.newOid);
      results.push({ ref: cmd.ref, ok, msg: ok ? undefined : "fetch first" });
    } catch (e) {
      results.push({ ref: cmd.ref, ok: false, msg: "update failed" });
    }
  }

  // Set HEAD symref to the (first created/updated) branch if it's a head.
  if (!unpackError && created && created.ref.startsWith("refs/heads/")) {
    const existingHead = await store.getHeadSymbolic(repo);
    if (!existingHead) {
      await store.setSymbolicRef(repo, "HEAD", created.ref);
    }
  }

  // Build report-status: `unpack ok\n` (or `unpack <error>\n`) then per-ref status.
  const out: Buffer[] = [];
  out.push(encode(unpackError ? `unpack ${unpackError}\n` : "unpack ok\n"));
  for (const r of results) {
    if (r.ok) out.push(encode(`ok ${r.ref}\n`));
    else out.push(encode(`ng ${r.ref} ${r.msg ?? "failed"}\n`));
  }
  out.push(FLUSH);
  return Buffer.concat(out);
}
