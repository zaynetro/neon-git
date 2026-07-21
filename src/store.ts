// Postgres object store for the Neon git server.
//
// Stores git loose objects and refs in Postgres. Object content goes into a
// `bytea` column via the @neondatabase/serverless websocket Pool, which
// round-trips Buffers byte-equal (verified by the Step-0 spike).

import { neonConfig, Pool } from "@neondatabase/serverless";
import { Buffer } from "node:buffer";
import * as storage from "./storage.js";

// Blobs larger than this are offloaded to Neon Storage (S3) instead of inline
// `bytea`. Measured on the uncompressed `content` size (the `size` arg), which
// is what clone needs to reconstruct the object. 1 MiB.
export const OFFLOAD_THRESHOLD = 1024 * 1024;

// The serverless driver needs a WebSocket implementation in Node. Node 24 has
// a global WebSocket; wire it up once.
if (!neonConfig.webSocketConstructor && typeof (globalThis as any).WebSocket !== "undefined") {
  neonConfig.webSocketConstructor = (globalThis as any).WebSocket;
}

let _pool: Pool | undefined;

function pool(): Pool {
  if (!_pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL not set in process.env");
    _pool = new Pool({ connectionString });
  }
  return _pool;
}

export type StoredObject = {
  oid: string;
  type: string;
  size: number;
  data: Buffer;
};

// Internal: a row as stored, where `data` may be NULL when the object's bytes
// live in Neon Storage (S3) under `storageKey`.
type ObjectRow = {
  oid: string;
  type: string;
  size: number;
  data: Buffer | null;
  storageKey: string | null;
};

export type Ref = {
  name: string;
  oid: string | null;
  symbolic: string | null;
};

// A repo name safe to use as a Postgres repo_id and an S3 key prefix. The name
// comes from the request path on a public, unauthenticated endpoint; without a
// strict allowlist a crafted name (embedded slash via %2F, "..", empty) could
// forge another repo's S3 key prefix. Keep in sync with storage.ts's REPO_RE.
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isValidRepoName(repo: string): boolean {
  return REPO_NAME_RE.test(repo);
}

// A git object id is exactly 40 lowercase hex (SHA-1).
const OID_RE = /^[0-9a-f]{40}$/;

export function isValidOid(oid: string): boolean {
  return OID_RE.test(oid);
}

let _bootstrapped = false;

export async function bootstrap(): Promise<void> {
  if (_bootstrapped) return;
  const p = pool();
  // Fresh-branch schema. `data` is nullable and a `storage_key` pointer column
  // exists from the start (Demo 3). For branches that already have the Demo 1
  // table (`data bytea NOT NULL`, no storage_key) this is a no-op — run
  // migrate() once at deploy to evolve those. This stays on the hot path, so it
  // must remain cheap and lock-free when the table already exists; the schema
  // EVOLUTION (ALTER, which takes ACCESS EXCLUSIVE) lives in migrate() instead.
  await p.query(`
    CREATE TABLE IF NOT EXISTS objects (
      repo_id     text NOT NULL,
      oid         text NOT NULL,
      type        text NOT NULL,
      size        int  NOT NULL,
      data        bytea,
      storage_key text,
      PRIMARY KEY (repo_id, oid)
    )
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS refs (
      repo_id  text NOT NULL,
      name     text NOT NULL,
      oid      text,
      symbolic text,
      PRIMARY KEY (repo_id, name)
    )
  `);
  // Demo 4: repo ownership. All repos are private and owner-only; `owner_subject`
  // is the Neon Auth JWT `sub` (the stable Better Auth user id) of the first
  // authenticated pusher. A repo with a row here is claimed; a repo with objects
  // but no row is a legacy/unclaimed repo (backfill assigns it an owner at deploy).
  await p.query(`
    CREATE TABLE IF NOT EXISTS repos (
      repo_id       text PRIMARY KEY,
      owner_subject text NOT NULL
    )
  `);
  _bootstrapped = true;
}

// One-shot schema evolution for branches created under the Demo 1 schema
// (`objects.data bytea NOT NULL`, no `storage_key`). Idempotent. Run ONCE at
// deploy time (e.g. via scripts/migrate.mjs) — NOT on every cold start: the
// ALTERs take an ACCESS EXCLUSIVE lock, and racing isolates would contend.
export async function migrate(): Promise<void> {
  const p = pool();
  await p.query(`ALTER TABLE objects ADD COLUMN IF NOT EXISTS storage_key text`);
  await p.query(`ALTER TABLE objects ALTER COLUMN data DROP NOT NULL`);
}

function toBuffer(v: unknown): Buffer {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "string" && v.startsWith("\\x")) return Buffer.from(v.slice(2), "hex");
  throw new Error(`unexpected bytea JS type: ${typeof v}`);
}

export async function putObject(
  repo: string,
  oid: string,
  type: string,
  size: number,
  data: Buffer,
): Promise<void> {
  // Demo 3: offload large blobs to Neon Storage. Only blobs (commit/tree/tag
  // are tiny); threshold on uncompressed content size. Write the bytes to S3
  // FIRST, then the pointer row — so a row never references a missing object
  // (a crash between the two leaves a harmless, content-addressed orphan in the
  // bucket). The row keeps type/size; data is NULL.
  //
  // The decision is DETERMINISTIC (size/type only), independent of whether the
  // storage env happens to be present: a >threshold blob always offloads, so a
  // given oid is never sometimes-inline / sometimes-pointer (which would let
  // `ON CONFLICT DO NOTHING` strand bytes). If storage is unconfigured, the S3
  // PUT throws and the push fails loudly rather than silently storing inline.
  if (type === "blob" && size > OFFLOAD_THRESHOLD) {
    const key = await storage.putBytes(repo, oid, data);
    await pool().query(
      `INSERT INTO objects (repo_id, oid, type, size, data, storage_key)
       VALUES ($1, $2, $3, $4, NULL, $5)
       ON CONFLICT (repo_id, oid) DO NOTHING`,
      [repo, oid, type, size, key],
    );
    return;
  }
  await pool().query(
    `INSERT INTO objects (repo_id, oid, type, size, data, storage_key)
     VALUES ($1, $2, $3, $4, $5, NULL)
     ON CONFLICT (repo_id, oid) DO NOTHING`,
    [repo, oid, type, size, data],
  );
}

// Resolve a row's bytes: inline `data`, or fetch from Neon Storage when the row
// is a pointer (`data IS NULL`, `storage_key` set).
async function rowBytes(repo: string, row: ObjectRow): Promise<Buffer> {
  if (row.data !== null) return row.data;
  if (row.storageKey !== null) return storage.getBytes(repo, row.oid);
  throw new Error(`object ${row.oid} has neither inline data nor storage_key`);
}

export async function getObject(repo: string, oid: string): Promise<StoredObject | null> {
  const res = await pool().query(
    `SELECT oid, type, size, data, storage_key FROM objects WHERE repo_id = $1 AND oid = $2`,
    [repo, oid],
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0];
  const row: ObjectRow = {
    oid: r.oid,
    type: r.type,
    size: r.size,
    data: r.data == null ? null : toBuffer(r.data),
    storageKey: r.storage_key ?? null,
  };
  return { oid: row.oid, type: row.type, size: row.size, data: await rowBytes(repo, row) };
}

// Object type + size without its bytes. Selecting no `data` column means
// offloaded blobs are NOT fetched from S3 — used by the UI image path, which
// only needs the size (the browser fetches the bytes once via the raw route).
export async function getObjectMeta(
  repo: string,
  oid: string,
): Promise<{ oid: string; type: string; size: number } | null> {
  const res = await pool().query(
    `SELECT oid, type, size FROM objects WHERE repo_id = $1 AND oid = $2`,
    [repo, oid],
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0];
  return { oid: r.oid, type: r.type, size: r.size };
}

// List the repos owned by `subject` (all repos are private + owner-only, so the
// UI index only ever shows the caller's own repos). A repo appears once it is
// claimed in `repos`; unclaimed repos with objects are backfilled at deploy.
export async function listReposForOwner(subject: string): Promise<string[]> {
  await bootstrap();
  const res = await pool().query(
    `SELECT repo_id FROM repos WHERE owner_subject = $1 ORDER BY repo_id`,
    [subject],
  );
  return res.rows.map((r: any) => r.repo_id);
}

// Owner subject of a repo, or null if the repo is unclaimed (no row yet).
export async function getRepoOwner(repo: string): Promise<string | null> {
  const res = await pool().query(
    `SELECT owner_subject FROM repos WHERE repo_id = $1`,
    [repo],
  );
  return res.rows.length ? res.rows[0].owner_subject : null;
}

// Claim an unclaimed repo for `subject`, atomically. Returns the resulting owner
// (the existing owner if already claimed, else `subject`). `ON CONFLICT DO
// NOTHING RETURNING` makes concurrent first-pushes a real race with one winner;
// the follow-up SELECT resolves the owner when we lost (or it was pre-claimed).
export async function claimRepo(repo: string, subject: string): Promise<string> {
  const ins = await pool().query(
    `INSERT INTO repos (repo_id, owner_subject) VALUES ($1, $2)
     ON CONFLICT (repo_id) DO NOTHING
     RETURNING owner_subject`,
    [repo, subject],
  );
  if (ins.rows.length) return ins.rows[0].owner_subject;
  const owner = await getRepoOwner(repo);
  if (owner === null) throw new Error(`claimRepo: repo ${repo} vanished after conflict`);
  return owner;
}

// Backfill: assign `subject` as owner of every repo that has objects but no
// ownership row yet. Run once at deploy so legacy repos (Demo 1-3) don't lock
// everyone out under the all-private model. Idempotent (ON CONFLICT DO NOTHING).
export async function backfillOwners(subject: string): Promise<number> {
  const res = await pool().query(
    `INSERT INTO repos (repo_id, owner_subject)
     SELECT DISTINCT repo_id, $1 FROM objects
     ON CONFLICT (repo_id) DO NOTHING`,
    [subject],
  );
  return res.rowCount ?? 0;
}

export async function getAllOids(repo: string): Promise<string[]> {
  const res = await pool().query(`SELECT oid FROM objects WHERE repo_id = $1`, [repo]);
  return res.rows.map((r: any) => r.oid);
}

// Whether the repo has any stored objects. Used to decide if an ownerless repo
// is a genuinely-empty new repo (claimable on first push) vs a pre-existing repo
// that lost/never had an owner row (must NOT be claimable — see authorizeGit).
export async function repoHasObjects(repo: string): Promise<boolean> {
  const res = await pool().query(
    `SELECT 1 FROM objects WHERE repo_id = $1 LIMIT 1`,
    [repo],
  );
  return res.rows.length > 0;
}

export async function getAllObjects(repo: string): Promise<StoredObject[]> {
  const res = await pool().query(
    `SELECT oid, type, size, data, storage_key FROM objects WHERE repo_id = $1`,
    [repo],
  );
  const rows: ObjectRow[] = res.rows.map((r: any) => ({
    oid: r.oid,
    type: r.type,
    size: r.size,
    data: r.data == null ? null : toBuffer(r.data),
    storageKey: r.storage_key ?? null,
  }));
  // Offloaded rows (data IS NULL) fetch their bytes from Neon Storage; fan the
  // S3 GETs out in parallel so clone latency is ~one round-trip, not N.
  return Promise.all(
    rows.map(async (row) => ({
      oid: row.oid,
      type: row.type,
      size: row.size,
      data: await rowBytes(repo, row),
    })),
  );
}

export async function getRefs(repo: string): Promise<Ref[]> {
  const res = await pool().query(
    `SELECT name, oid, symbolic FROM refs WHERE repo_id = $1 ORDER BY name`,
    [repo],
  );
  return res.rows.map((r: any) => ({ name: r.name, oid: r.oid, symbolic: r.symbolic }));
}

export async function getRef(repo: string, name: string): Promise<Ref | null> {
  const res = await pool().query(
    `SELECT name, oid, symbolic FROM refs WHERE repo_id = $1 AND name = $2`,
    [repo, name],
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0];
  return { name: r.name, oid: r.oid, symbolic: r.symbolic };
}

const ZERO_OID = "0000000000000000000000000000000000000000";

// Transactional compare-and-swap on a ref.
// oldOid === ZERO_OID (or null) means "create" (must not already exist).
// newOid === ZERO_OID means "delete".
// Returns true on success, false if the precondition failed.
export async function casRef(
  repo: string,
  name: string,
  oldOid: string,
  newOid: string,
): Promise<boolean> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const cur = await client.query(
      `SELECT oid FROM refs WHERE repo_id = $1 AND name = $2 FOR UPDATE`,
      [repo, name],
    );
    const existing: string | null = cur.rows.length ? cur.rows[0].oid : null;
    const creating = oldOid === ZERO_OID || oldOid === "";

    if (creating) {
      // Atomic create: insert only if absent. `ON CONFLICT DO NOTHING` +
      // rowCount makes concurrent creates of the same ref a real CAS (one wins,
      // the loser gets false) rather than last-writer-wins, and also rejects a
      // create that collides with an existing row (incl. a symbolic ref).
      const ins = await client.query(
        `INSERT INTO refs (repo_id, name, oid, symbolic)
         VALUES ($1, $2, $3, NULL)
         ON CONFLICT (repo_id, name) DO NOTHING`,
        [repo, name, newOid],
      );
      if (ins.rowCount === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query("COMMIT");
      return true;
    }

    // For update/delete, the current oid must match oldOid exactly.
    if (existing !== oldOid) {
      await client.query("ROLLBACK");
      return false;
    }

    if (newOid === ZERO_OID) {
      await client.query(`DELETE FROM refs WHERE repo_id = $1 AND name = $2`, [repo, name]);
    } else {
      await client.query(
        `UPDATE refs SET oid = $3, symbolic = NULL WHERE repo_id = $1 AND name = $2`,
        [repo, name, newOid],
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Set a symbolic ref (e.g. HEAD -> refs/heads/main).
export async function setSymbolicRef(
  repo: string,
  name: string,
  target: string,
): Promise<void> {
  await pool().query(
    `INSERT INTO refs (repo_id, name, oid, symbolic)
     VALUES ($1, $2, NULL, $3)
     ON CONFLICT (repo_id, name) DO UPDATE SET symbolic = EXCLUDED.symbolic, oid = NULL`,
    [repo, name, target],
  );
}

// Resolve HEAD: returns the symbolic target (e.g. refs/heads/main) if HEAD is a
// symref, else null.
export async function getHeadSymbolic(repo: string): Promise<string | null> {
  const r = await getRef(repo, "HEAD");
  return r?.symbolic ?? null;
}
