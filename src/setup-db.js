import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySchema, pool } from './db.js';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  console.log(`[db] applying schema to "${config.databaseName}" ...`);
  await applySchema(sql);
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
