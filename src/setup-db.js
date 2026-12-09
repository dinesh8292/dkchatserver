import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDatabase, pool } from './db.js';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await ensureDatabase();
  console.log(`[db] applying schema to "${config.databaseName}" ...`);
  await pool.query(sql);
  console.log('[db] schema ready');
  await pool.end();
}

main().catch(async (err) => {
  console.error('[db] setup failed:', err.message);
  try {
    await pool.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
