/**
 * One-time migration: copies the existing PostgreSQL data into MySQL.
 *
 *   node src/migrate-from-pg.js
 *
 * Environment (all optional):
 *   POSTGRES_URL     default postgres://postgres:8292@localhost:5432/dkchat
 *   POSTGRES_SCHEMA  default app
 *   DATABASE_URL     MySQL target (same value the server uses)
 *
 * It is safe to run more than once: the schema is only created if missing and
 * rows are inserted with INSERT IGNORE, so existing rows are left untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import mysql from 'mysql2/promise';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const pgUrl =
  process.env.POSTGRES_URL ||
  'postgres://postgres:8292@localhost:5432/dkchat';
const pgSchema = process.env.POSTGRES_SCHEMA || 'app';

const TARGET_TABLES = [
  'users',
  'contacts',
  'blocked_users',
  'chats',
  'chat_members',
  'messages',
  'message_reads',
  'message_reactions',
  'message_deletes',
  'message_stars',
  'polls',
  'poll_votes',
  'statuses',
  'status_views',
  'status_reactions',
  'calls',
  'app_settings',
];

function mysqlBaseConfig() {
  const url = new URL(config.databaseUrl);
  const base = {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: false,
    multipleStatements: true,
  };
  if (config.dbSsl) base.ssl = { rejectUnauthorized: false };
  return base;
}

function shapeRow(table, row) {
  const data = { ...row };
  if (table === 'polls' && data.options != null && typeof data.options === 'object') {
    data.options = JSON.stringify(data.options);
  }
  // PostgreSQL used "key"; the MySQL schema calls it setting_key.
  if (table === 'app_settings' && 'key' in data) {
    data.setting_key = data.key;
    delete data.key;
  }
  return data;
}

async function main() {
  const dbName = config.databaseName;

  // ---- 1. Make sure the MySQL database exists ----
  const bootstrap = await mysql.createConnection(mysqlBaseConfig());
  await bootstrap.query(
    `CREATE DATABASE IF NOT EXISTS \`${dbName}\`
     CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
  );
  await bootstrap.end();
  console.log(`[migrate] database "${dbName}" ready`);

  const my = await mysql.createConnection({
    ...mysqlBaseConfig(),
    database: dbName,
  });

  // ---- 2. Apply the MySQL schema ----
  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await my.query(schemaSql);
  console.log('[migrate] schema ready');

  // ---- 3. Read everything from PostgreSQL ----
  const pgc = new pg.Client({ connectionString: pgUrl });
  await pgc.connect();
  await pgc.query(`SET search_path TO ${pgSchema}, public`);

  const dump = {};
  for (const table of TARGET_TABLES) {
    const { rows } = await pgc.query(`SELECT * FROM ${table}`);
    dump[table] = rows;
  }
  await pgc.end();

  // ---- 4. Copy into MySQL ----
  await my.query('SET FOREIGN_KEY_CHECKS = 0');
  const counts = {};
  try {
    for (const table of TARGET_TABLES) {
      const rows = dump[table] || [];
      let copied = 0;
      for (const original of rows) {
        const data = shapeRow(table, original);
        const columns = Object.keys(data);
        if (!columns.length) continue;
        const columnSql = columns.map((c) => `\`${c}\``).join(', ');
        const valueSql = columns.map(() => '?').join(', ');
        await my.query(
          `INSERT IGNORE INTO \`${table}\` (${columnSql}) VALUES (${valueSql})`,
          columns.map((c) => data[c])
        );
        copied += 1;
      }
      counts[table] = { source: rows.length, copied };
      console.log(`[migrate] ${table}: ${copied}/${rows.length}`);
    }
  } finally {
    await my.query('SET FOREIGN_KEY_CHECKS = 1');
  }

  // ---- 5. Verify ----
  let ok = true;
  for (const table of TARGET_TABLES) {
    const [result] = await my.query(
      `SELECT COUNT(*) AS count FROM \`${table}\``
    );
    const targetCount = Number(result[0].count);
    const sourceCount = dump[table].length;
    const state = targetCount >= sourceCount ? 'ok' : 'MISMATCH';
    if (targetCount < sourceCount) ok = false;
    console.log(
      `[migrate] verify ${table}: source=${sourceCount} mysql=${targetCount} ${state}`
    );
  }

  await my.end();
  if (!ok) {
    throw new Error('Some rows were not copied; see the table counts above.');
  }
  console.log('[migrate] done');
}

main().catch(async (err) => {
  console.error('[migrate] failed:', err.message);
  process.exit(1);
});
