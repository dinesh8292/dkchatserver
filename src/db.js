import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { config } from './config.js';

/**
 * MySQL data layer with a small postgres-ish compatibility surface so the rest
 * of the code can keep using `query(text, params)` and `{ rows, rowCount }`.
 *
 * Two conveniences are handled here:
 *   - `$1`, `$2`, ... placeholders are rewritten to `?` (repeated params are
 *     duplicated automatically, so `$1` can appear several times).
 *   - `now()` is rewritten to `UTC_TIMESTAMP(3)`. All timestamps are stored as
 *     UTC `DATETIME(3)` values, so the server behaves the same in any timezone.
 */

const connectionUrl = new URL(config.databaseUrl);
const poolConfig = {
  host: connectionUrl.hostname,
  port: Number(connectionUrl.port || 3306),
  user: decodeURIComponent(connectionUrl.username),
  password: decodeURIComponent(connectionUrl.password),
  database: connectionUrl.pathname.replace(/^\//, '') || config.databaseName,
  waitForConnections: true,
  connectionLimit: 20,
  queueLimit: 0,
  charset: 'utf8mb4',
  timezone: 'Z',
  dateStrings: false,
  decimalNumbers: true,
  supportBigNumbers: true,
  bigNumberStrings: false,
  multipleStatements: true,
  // TINYINT(1) is how MySQL stores booleans; expose them as real booleans.
  typeCast(field, next) {
    if (field.type === 'TINY' && Number(field.length) === 1) {
      const value = field.string();
      return value === null ? null : value !== '0';
    }
    return next();
  },
};

if (config.dbSsl) {
  poolConfig.ssl = { rejectUnauthorized: false };
}

export const pool = mysql.createPool(poolConfig);

/**
 * Creates the target database if it does not exist yet. Called by setup, the
 * migration script and AUTO_SETUP so a fresh machine only needs MySQL running.
 */
export async function ensureDatabase() {
  const conn = await mysql.createConnection({
    ...poolConfig,
    database: undefined,
    multipleStatements: false,
  });
  try {
    await conn.query(
      `CREATE DATABASE IF NOT EXISTS \`${poolConfig.database}\`
       CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
    );
  } finally {
    await conn.end();
  }
}

export const newId = () => crypto.randomUUID();

/**
 * Applies schema.sql and adds columns introduced after the first release.
 * `CREATE TABLE IF NOT EXISTS` never touches existing tables, so upgrades to an
 * existing database need these explicit, idempotent ALTERs.
 */
export async function applySchema(schemaSql) {
  await ensureDatabase();
  await pool.query(schemaSql);

  const additions = [
    ['users', 'public_key', 'ADD COLUMN public_key VARCHAR(120) NULL'],
    ['messages', 'encrypted', 'ADD COLUMN encrypted TINYINT(1) NOT NULL DEFAULT 0'],
    ['chats', 'is_secret', 'ADD COLUMN is_secret TINYINT(1) NOT NULL DEFAULT 0'],
    ['calls', 'is_private', 'ADD COLUMN is_private TINYINT(1) NOT NULL DEFAULT 0'],
  ];

  for (const [table, column, ddl] of additions) {
    const [rows] = await pool.query(
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [poolConfig.database, table, column]
    );
    if (!rows.length) {
      console.log(`[db] adding ${table}.${column}`);
      await pool.query(`ALTER TABLE \`${table}\` ${ddl}`);
    }
  }
}

const NOW_RE = /\bnow\s*\(\s*\)/gi;
const PARAM_RE = /\$(\d+)/g;

function translate(text, params = []) {
  const values = [];
  const sql = String(text)
    .replace(NOW_RE, 'UTC_TIMESTAMP(3)')
    .replace(PARAM_RE, (_match, index) => {
      values.push(params[Number(index) - 1]);
      return '?';
    });
  return { sql, values };
}

async function run(executor, text, params) {
  const { sql, values } = translate(text, params);
  const [result] = await executor.query(sql, values);

  if (Array.isArray(result)) {
    // SELECT (or a multi-statement script): mysql2 returns the row array.
    return { rows: result, rowCount: result.length };
  }

  const header = result || {};
  return {
    rows: header.rows || [],
    rowCount: header.affectedRows ?? 0,
    insertId: header.insertId,
  };
}

export const query = (text, params) => run(pool, text, params);

export function withTransaction(fn) {
  return (async () => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const client = { query: (text, params) => run(conn, text, params) };
      const result = await fn(client);
      await conn.commit();
      return result;
    } catch (err) {
      try {
        await conn.rollback();
      } catch {
        /* ignore rollback errors */
      }
      throw err;
    } finally {
      conn.release();
    }
  })();
}
