import dotenv from 'dotenv';

dotenv.config();

const databaseUrl =
  process.env.DATABASE_URL ||
  'mysql://root:8292@localhost:3306/dkchat';

let databaseName = 'dkchat';
try {
  const parsed = new URL(databaseUrl);
  databaseName = parsed.pathname.replace(/^\//, '') || 'dkchat';
} catch {
  /* keep the default */
}

const flag = (value) =>
  ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());

export const config = {
  port: Number(process.env.PORT || 4000),
  databaseUrl,
  databaseName,
  jwtSecret: process.env.JWT_SECRET || 'dkchat-dev-secret',
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  tokenTtl: '30d',
  httpsKey: process.env.HTTPS_KEY || '',
  httpsCert: process.env.HTTPS_CERT || '',
  // Managed MySQL providers (PlanetScale, Aiven, RDS, ...) usually require TLS.
  dbSsl: flag(process.env.DBSSL),
  autoSetup: flag(process.env.AUTO_SETUP),
};
