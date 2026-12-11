import { Router } from 'express';
import { newId, query } from '../db.js';
import { asyncHandler, HttpError, mapUser } from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT c.*,
        cu.name AS caller_name, cu.username AS caller_username, cu.avatar_url AS caller_avatar,
        ce.name AS callee_name, ce.username AS callee_username, ce.avatar_url AS callee_avatar
       FROM calls c
       LEFT JOIN users cu ON cu.id = c.caller_id
       LEFT JOIN users ce ON ce.id = c.callee_id
       WHERE (c.caller_id = $1 OR c.callee_id = $1)
         AND c.is_private = 0
       ORDER BY c.created_at DESC
       LIMIT 80`,
      [req.user.id]
    );

    const calls = rows.map((c) => {
      const outgoing = c.caller_id === req.user.id;
      const peer = outgoing
        ? {
            id: c.callee_id,
            name: c.callee_name,
            username: c.callee_username,
            avatarUrl: c.callee_avatar,
          }
        : {
            id: c.caller_id,
            name: c.caller_name,
            username: c.caller_username,
            avatarUrl: c.caller_avatar,
          };
      return {
        id: c.id,
        chatId: c.chat_id,
        type: c.type,
        status: c.status,
        duration: c.duration,
        direction: outgoing ? 'outgoing' : 'incoming',
        createdAt: c.created_at,
        startedAt: c.started_at,
        endedAt: c.ended_at,
        peer,
      };
    });
    res.json({ calls });
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const { calleeId, chatId, type, status, duration, isPrivate } = req.body || {};
    if (!calleeId) throw new HttpError(400, 'calleeId required');
    const id = newId();
    await query(
      `INSERT INTO calls (id, chat_id, caller_id, callee_id, type, is_private, status, duration)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        chatId || null,
        req.user.id,
        calleeId,
        type === 'video' ? 'video' : 'voice',
        Boolean(isPrivate),
        status || 'ended',
        Number(duration) || 0,
      ]
    );
    const { rows } = await query('SELECT * FROM calls WHERE id = $1', [id]);
    res.status(201).json({ call: rows[0] });
  })
);

router.delete(
  '/',
  asyncHandler(async (req, res) => {
    await query('DELETE FROM calls WHERE caller_id = $1 OR callee_id = $1', [
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

router.get(
  '/user/:id',
  asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.params.id,
    ]);
    if (!rows[0]) throw new HttpError(404, 'User not found');
    res.json({ user: mapUser(rows[0]) });
  })
);

export default router;
