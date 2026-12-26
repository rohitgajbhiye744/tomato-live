import { Client } from "pg";
import { readFileSync } from "node:fs";
async function migrate() {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query(readFileSync("migrations/001.sql", "utf8"));
  } finally {
    await c.end();
  }
}
void migrate();
