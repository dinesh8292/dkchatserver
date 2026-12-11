import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { newId, query } from './db.js';
import { chatRoom, publicUser, userRoom } from './helpers.js';

const online = new Map(); // userId -> Set<socketId>

export function attachSockets(io) {
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('unauthorized'));
      const payload = jwt.verify(token, config.jwtSecret);
      const { rows } = await query('SELECT * FROM users WHERE id = $1', [
        payload.sub,
      ]);
      if (!rows[0]) return next(new Error('unauthorized'));
      socket.user = rows[0];
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', async (socket) => {
    const user = socket.user;
    const uid = user.id;
    socket.data.calls = {};
    socket.join(userRoom(uid));

    try {
      const memberships = await query(
        'SELECT chat_id FROM chat_members WHERE user_id = $1',
        [uid]
      );
      for (const row of memberships.rows) {
        socket.join(chatRoom(row.chat_id));
      }
    } catch (err) {
      console.error('[socket] memberships failed', err.message);
    }

    const sockets = online.get(uid) || new Set();
    const cameOnline = sockets.size === 0;
    sockets.add(socket.id);
    online.set(uid, sockets);

    if (cameOnline) {
      const now = new Date().toISOString();
      await query(
        'UPDATE users SET is_online = TRUE, last_seen = now() WHERE id = $1',
        [uid]
      );
      io.emit('presence', { userId: uid, isOnline: true, lastSeen: now });
    }
    socket.emit('presence:snapshot', {
      online: [...online.keys()],
    });

    socket.on('chat:join', ({ chatId } = {}) => {
      if (chatId) socket.join(chatRoom(chatId));
    });

    socket.on('typing', ({ chatId, typing } = {}) => {
      if (!chatId) return;
      socket.to(chatRoom(chatId)).emit('typing', {
        chatId,
        userId: uid,
        name: user.name,
        typing: Boolean(typing),
      });
    });

    socket.on('call:invite', async (payload, ack) => {
      try {
        const { to, chatId, type } = payload || {};
        if (!to || to === uid) return ack?.({ error: 'Invalid recipient' });

        const blocked = await query(
          `SELECT 1 FROM blocked_users
           WHERE (blocker_id = $1 AND blocked_id = $2)
              OR (blocker_id = $2 AND blocked_id = $1)`,
          [uid, to]
        );
        if (blocked.rowCount) return ack?.({ error: 'User unavailable' });

        const target = await query('SELECT id FROM users WHERE id = $1', [to]);
        if (!target.rowCount) return ack?.({ error: 'User not found' });

        const callType = type === 'video' ? 'video' : 'voice';
        let isPrivate = Boolean(payload?.private);
        if (chatId) {
          const chatRow = await query(
            'SELECT is_secret FROM chats WHERE id = $1',
            [chatId]
          );
          if (chatRow.rows[0]?.is_secret) isPrivate = true;
        }
        const callId = newId();
        await query(
          `INSERT INTO calls (id, chat_id, caller_id, callee_id, type, is_private, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'ringing')`,
          [callId, chatId || null, uid, to, callType, isPrivate]
        );
        const { rows } = await query(
          'SELECT created_at FROM calls WHERE id = $1',
          [callId]
        );
        socket.data.calls[callId] = to;

        io.to(userRoom(to)).emit('call:incoming', {
          callId,
          chatId: chatId || null,
          type: callType,
          private: isPrivate,
          from: publicUser(user),
          createdAt: rows[0].created_at,
        });
        ack?.({
          callId,
          call: {
            callId,
            chatId: chatId || null,
            type: callType,
            private: isPrivate,
            peer: publicUser(user),
          },
        });
      } catch (err) {
        console.error('[socket] call invite failed', err.message);
        ack?.({ error: 'Could not place the call' });
      }
    });

    socket.on('call:accept', async ({ callId, to } = {}, ack) => {
      try {
        await query(
          `UPDATE calls SET status = 'ongoing', started_at = now()
           WHERE id = $1 AND callee_id = $2 AND status = 'ringing'`,
          [callId, uid]
        );
        socket.data.calls[callId] = to;
        io.to(userRoom(to)).emit('call:accepted', {
          callId,
          by: publicUser(user),
        });
        ack?.({ ok: true });
      } catch {
        ack?.({ error: 'Could not accept the call' });
      }
    });

    socket.on('call:decline', async ({ callId, to } = {}) => {
      await query(
        `UPDATE calls SET status = 'declined', ended_at = now()
         WHERE id = $1 AND status IN ('ringing','ongoing')`,
        [callId]
      );
      if (to) {
        io.to(userRoom(to)).emit('call:declined', { callId, by: uid });
      }
    });

    for (const event of ['call:offer', 'call:answer', 'call:ice']) {
      socket.on(event, ({ callId, to, data } = {}) => {
        if (!to) return;
        io.to(userRoom(to)).emit(event, { callId, from: uid, data });
      });
    }

    socket.on('call:end', async ({ callId, to } = {}) => {
      try {
        const { rows } = await query('SELECT * FROM calls WHERE id = $1', [
          callId,
        ]);
        const call = rows[0];
        if (call) {
          const duration = call.started_at
            ? Math.max(
                0,
                Math.round(
                  (Date.now() - new Date(call.started_at).getTime()) / 1000
                )
              )
            : 0;
          const status = call.started_at ? 'ended' : 'missed';
          await query(
            `UPDATE calls SET status = $2, ended_at = now(), duration = $3
             WHERE id = $1`,
            [callId, status, duration]
          );
        }
        if (to) {
          io.to(userRoom(to)).emit('call:ended', { callId, by: uid });
        }
        delete socket.data.calls[callId];
      } catch (err) {
        console.error('[socket] call end failed', err.message);
      }
    });

    socket.on('disconnect', async () => {
      for (const [callId, peerId] of Object.entries(socket.data.calls || {})) {
        try {
          const { rows } = await query('SELECT * FROM calls WHERE id = $1', [
            callId,
          ]);
          const call = rows[0];
          if (call && ['ringing', 'ongoing'].includes(call.status)) {
            const duration = call.started_at
              ? Math.max(
                  0,
                  Math.round(
                    (Date.now() - new Date(call.started_at).getTime()) / 1000
                  )
                )
              : 0;
            await query(
              `UPDATE calls SET status = $2, ended_at = now(), duration = $3
               WHERE id = $1`,
              [callId, call.started_at ? 'ended' : 'missed', duration]
            );
            io.to(userRoom(peerId)).emit('call:ended', {
              callId,
              by: uid,
              disconnected: true,
            });
          }
        } catch {
          /* ignore */
        }
      }

      const set = online.get(uid);
      if (!set) return;
      set.delete(socket.id);
      if (set.size === 0) {
        online.delete(uid);
        const now = new Date().toISOString();
        try {
          await query(
            'UPDATE users SET is_online = FALSE, last_seen = now() WHERE id = $1',
            [uid]
          );
        } catch {
          /* ignore */
        }
        io.emit('presence', { userId: uid, isOnline: false, lastSeen: now });
      }
    });
  });
}
