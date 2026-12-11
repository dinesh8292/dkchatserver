import express from 'express';
import cors from 'cors';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { config } from './config.js';
import { applySchema, pool } from './db.js';
import { HttpError } from './helpers.js';
import { attachSockets } from './sockets.js';
import { uploadDir } from './routes/uploads.js';

import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import chatRoutes from './routes/chats.js';
import messageRoutes from './routes/messages.js';
import statusRoutes from './routes/status.js';
import callRoutes from './routes/calls.js';
import uploadRoutes from './routes/uploads.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// Hosts without shell access (Render, Railway, Fly) can let the app apply the
// idempotent schema on boot by setting AUTO_SETUP=1.
if (config.autoSetup) {
  try {
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    console.log(`[db] ensuring schema "${config.databaseName}" ...`);
    await applySchema(sql);
    console.log('[db] schema ready');
  } catch (err) {
    const detail =
      err instanceof Error
        ? `${err.code ? `${err.code}: ` : ''}${err.message || err.stack || err.name}`
        : String(err);
    console.error('[db] automatic schema setup failed:', detail);
    process.exit(1);
  }
}

app.use(
  cors({
    origin: true,
    credentials: true,
  })
);
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true }));

app.use(
  '/uploads',
  express.static(uploadDir, {
    maxAge: '7d',
    setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
  })
);

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'dkchat', time: new Date().toISOString() });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/chats', chatRoutes);
app.use('/api/status', statusRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api', messageRoutes);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

const clientDist = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/uploads') || req.path.startsWith('/socket.io')) {
      return next();
    }
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err?.name === 'MulterError') {
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON in request body' });
  }
  if (err?.code === 'ER_DUP_ENTRY' || err?.code === '23505') {
    return res.status(409).json({ error: 'That value is already taken' });
  }
  if (err?.code === 'ER_NO_REFERENCED_ROW_2' || err?.code === '23503') {
    return res.status(400).json({ error: 'Related record not found' });
  }
  console.error('[api] unhandled error:', err);
  res.status(500).json({ error: 'Something went wrong on the server' });
});

const server = config.httpsKey && config.httpsCert
  ? https.createServer(
      {
        key: fs.readFileSync(path.resolve(config.httpsKey)),
        cert: fs.readFileSync(path.resolve(config.httpsCert)),
      },
      app
    )
  : http.createServer(app);

const io = new Server(server, {
  cors: { origin: true, credentials: true },
  maxHttpBufferSize: 2e6,
});
app.set('io', io);
attachSockets(io);

server.listen(config.port, () => {
  const scheme = config.httpsKey && config.httpsCert ? 'https' : 'http';
  console.log(`[dkchat] API listening on ${scheme}://localhost:${config.port}`);
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`[dkchat] on your network: ${scheme}://${net.address}:${config.port}`);
      }
    }
  }
});
