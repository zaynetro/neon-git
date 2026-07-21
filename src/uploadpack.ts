// git-upload-pack (clone/fetch) handling.
//
// Advertisement: list refs with caps + symref=HEAD on the first line.
// POST: ignore negotiation, pack ALL stored oids for the repo and send them
// after a `0008NAK\n` line (valid protocol v0, no side-band).

import git from "isomorphic-git";
import { Buffer } from "node:buffer";
import { encode, FLUSH } from "./pktline.js";
import { makeMemgit } from "./gitdir.js";
import * as store from "./store.js";

const AGENT = "neon-git/0.1";

// Resolve the HEAD target branch name (refs/heads/...). Falls back to the first
// available head ref, else refs/heads/main.
async function resolveHead(repo: string): Promise<string> {
  const sym = await store.getHeadSymbolic(repo);
  if (sym) return sym;
  const refs = await store.getRefs(repo);
  const head = refs.find((r) => r.oid && r.name.startsWith("refs/heads/"));
  return head?.name ?? "refs/heads/main";
}

export async function advertiseUploadPack(repo: string): Promise<Buffer> {
  await store.bootstrap();
  const refs = await store.getRefs(repo);
  const concrete = refs.filter((r) => r.oid && r.name.startsWith("refs/"));
  const headTarget = await resolveHead(repo);
  const headOid = concrete.find((r) => r.name === headTarget)?.oid ?? null;

  const out: Buffer[] = [];
  out.push(encode("# service=git-upload-pack\n"));
  out.push(FLUSH);

  if (concrete.length === 0) {
    // Empty repo advertisement: just a flush after the service line.
    out.push(FLUSH);
    return Buffer.concat(out);
  }

  const caps = `agent=${AGENT} symref=HEAD:${headTarget}`;

  // Advertise HEAD first (pointing at the resolved branch oid), then refs.
  let first = true;
  if (headOid) {
    out.push(encode(`${headOid} HEAD\0${caps}\n`));
    first = false;
  }
  for (const r of concrete) {
    if (first) {
      out.push(encode(`${r.oid} ${r.name}\0${caps}\n`));
      first = false;
    } else {
      out.push(encode(`${r.oid} ${r.name}\n`));
    }
  }
  out.push(FLUSH);
  return Buffer.concat(out);
}

export async function uploadPack(repo: string, _body: Buffer): Promise<Buffer> {
  await store.bootstrap();

  // Ignore want/have negotiation: send everything stored for this repo.
  const objects = await store.getAllObjects(repo);

  const mg = await makeMemgit();
  const oids: string[] = [];
  for (const obj of objects) {
    const written = await git.writeObject({
      fs: mg.fs,
      dir: mg.dir,
      gitdir: mg.gitdir,
      type: obj.type as any,
      object: obj.data,
      format: "content",
      oid: obj.oid,
    });
    oids.push(written);
  }

  const { packfile } = await git.packObjects({
    fs: mg.fs,
    dir: mg.dir,
    gitdir: mg.gitdir,
    oids,
    write: false,
    cache: mg.cache,
  });

  const out: Buffer[] = [];
  // Protocol v0: NAK then raw pack bytes (no side-band framing).
  out.push(encode("NAK\n"));
  out.push(Buffer.from(packfile as Uint8Array));
  return Buffer.concat(out);
}
