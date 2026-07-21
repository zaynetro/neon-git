// Demo 3 schema migration — run ONCE per branch at deploy time.
//
// Evolves a Demo 1 `objects` table (`data bytea NOT NULL`, no storage_key) to
// the Demo 3 shape (nullable data + storage_key pointer). Idempotent. Kept off
// the function hot path: the ALTERs take ACCESS EXCLUSIVE, so racing isolates
// must not run them on every cold start.
//
// Usage (point DATABASE_URL at the target branch):
//   DATABASE_URL="postgres://…/neondb?sslmode=require" node scripts/migrate.mjs
// or source the branch env file first:
//   set -a; . ./.env.dev; set +a; node scripts/migrate.mjs

import { Pool, neonConfig } from "@neondatabase/serverless";

if (!neonConfig.webSocketConstructor && typeof globalThis.WebSocket !== "undefined") {
  neonConfig.webSocketConstructor = globalThis.WebSocket;
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL not set");
  process.exit(1);
}

const pool = new Pool({ connectionString });
try {
  // CREATE for a brand-new branch (matches store.bootstrap()'s fresh schema).
  await pool.query(`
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
  // Evolve an existing Demo 1 table.
  await pool.query(`ALTER TABLE objects ADD COLUMN IF NOT EXISTS storage_key text`);
  await pool.query(`ALTER TABLE objects ALTER COLUMN data DROP NOT NULL`);

  // Report the resulting column shape so the deployer can eyeball it.
  const cols = await pool.query(
    `SELECT column_name, is_nullable, data_type
     FROM information_schema.columns
     WHERE table_name = 'objects'
     ORDER BY ordinal_position`,
  );
  console.log("objects columns after migrate:");
  for (const c of cols.rows) {
    console.log(`  ${c.column_name}: ${c.data_type} (nullable=${c.is_nullable})`);
  }
  console.log("migrate: OK");
} finally {
  await pool.end();
}
