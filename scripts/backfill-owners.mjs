// Demo 4 deploy step — create the `repos` table and backfill ownership.
//
// Under the all-private owner-only model, a repo with objects but no `repos`
// row would be inaccessible to everyone. Legacy repos (Demo 1-3: demo2, demo3,
// imgrepo, …) predate ownership, so assign them all to a demo owner subject at
// deploy. Idempotent (CREATE IF NOT EXISTS + ON CONFLICT DO NOTHING).
//
// Usage (point DATABASE_URL at the target branch, pass the owner's Neon Auth
// `sub` — the JWT subject / Better Auth user id):
//   DATABASE_URL="postgres://…/neondb?sslmode=require" \
//   OWNER_SUBJECT="00000000-0000-0000-0000-000000000000" \
//   node scripts/backfill-owners.mjs

import { Pool, neonConfig } from "@neondatabase/serverless";

if (!neonConfig.webSocketConstructor && typeof globalThis.WebSocket !== "undefined") {
  neonConfig.webSocketConstructor = globalThis.WebSocket;
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL not set");
  process.exit(1);
}
const owner = process.env.OWNER_SUBJECT;
if (!owner) {
  console.error("OWNER_SUBJECT not set (the demo owner's Neon Auth JWT `sub`)");
  process.exit(1);
}

const pool = new Pool({ connectionString });
try {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS repos (
      repo_id       text PRIMARY KEY,
      owner_subject text NOT NULL
    )
  `);
  const res = await pool.query(
    `INSERT INTO repos (repo_id, owner_subject)
     SELECT DISTINCT repo_id, $1 FROM objects
     ON CONFLICT (repo_id) DO NOTHING`,
    [owner],
  );
  console.log(`backfilled ${res.rowCount ?? 0} repo(s) to owner ${owner}`);
  const all = await pool.query(`SELECT repo_id, owner_subject FROM repos ORDER BY repo_id`);
  for (const r of all.rows) console.log(`  ${r.repo_id} -> ${r.owner_subject}`);
  console.log("backfill: OK");
} finally {
  await pool.end();
}
