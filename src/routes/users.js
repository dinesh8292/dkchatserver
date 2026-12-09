import { Router } from 'express';
import { query } from '../db.js';
import {
  asyncHandler,
  fullUser,
  HttpError,
  mapUser,
  publicUser,
} from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

router.get(
  '/search',
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const pattern = `%${q}%`;
    const { rows } = await query(
      `SELECT u.* FROM users u
       WHERE u.id <> $1
         AND ($2 = '' OR u.name LIKE $3 OR u.username LIKE $3 OR COALESCE(u.phone,'') LIKE $3)
         AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
       ORDER BY u.is_online DESC, u.name ASC
       LIMIT 30`,
      [req.user.id, q, pattern]
    );
    res.json({ users: rows.map(mapUser) });
  })
);

router.get(
  '/contacts',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT u.*, c.nickname FROM contacts c
       JOIN users u ON u.id = c.contact_id
       WHERE c.owner_id = $1
       ORDER BY u.is_online DESC, COALESCE(c.nickname, u.name) ASC`,
      [req.user.id]
    );
    res.json({
      contacts: rows.map((u) => ({
        ...mapUser(u),
        nickname: u.nickname,
      })),
    });
  })
);

router.post(
  '/contacts',
  asyncHandler(async (req, res) => {
    const userId = req.body?.userId;
    if (!userId) throw new HttpError(400, 'userId is required');
    if (userId === req.user.id)
      throw new HttpError(400, 'You cannot add yourself');

    const target = await query('SELECT id, name FROM users WHERE id = $1', [
      userId,
    ]);
    if (!target.rowCount) throw new HttpError(404, 'User not found');

    await query(
      `INSERT INTO contacts (owner_id, contact_id, nickname)
       VALUES ($1, $2, $3)
       ON DUPLICATE KEY UPDATE nickname = COALESCE(VALUES(nickname), nickname)`,
      [req.user.id, userId, req.body?.nickname || null]
    );
    res.status(201).json({ ok: true });
  })
);

router.delete(
  '/contacts/:userId',
  asyncHandler(async (req, res) => {
    await query(
      'DELETE FROM contacts WHERE owner_id = $1 AND contact_id = $2',
      [req.user.id, req.params.userId]
    );
    res.json({ ok: true });
  })
);

router.get(
  '/blocked',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT u.* FROM blocked_users b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1`,
      [req.user.id]
    );
    res.json({ users: rows.map(mapUser) });
  })
);

router.post(
  '/block',
  asyncHandler(async (req, res) => {
    const userId = req.body?.userId;
    if (!userId || userId === req.user.id) {
      throw new HttpError(400, 'Invalid user');
    }
    await query(
      `INSERT IGNORE INTO blocked_users (blocker_id, blocked_id) VALUES ($1, $2)`,
      [req.user.id, userId]
    );
    await query(
      'DELETE FROM contacts WHERE (owner_id = $1 AND contact_id = $2) OR (owner_id = $2 AND contact_id = $1)',
      [req.user.id, userId]
    );
    res.status(201).json({ ok: true });
  })
);

router.delete(
  '/block/:userId',
  asyncHandler(async (req, res) => {
    await query(
      'DELETE FROM blocked_users WHERE blocker_id = $1 AND blocked_id = $2',
      [req.user.id, req.params.userId]
    );
    res.json({ ok: true });
  })
);

router.get(
  '/me/full',
  asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.user.id,
    ]);
    if (!rows[0]) throw new HttpError(404, 'Account not found');
    res.json({ user: fullUser(rows[0]) });
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.params.id,
    ]);
    if (!rows[0]) throw new HttpError(404, 'User not found');

    const contact = await query(
      'SELECT 1 FROM contacts WHERE owner_id = $1 AND contact_id = $2',
      [req.user.id, req.params.id]
    );
    const blocked = await query(
      `SELECT 1 FROM blocked_users
       WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
      [req.user.id, req.params.id]
    );

    const u = rows[0];
    const canSeePhoto =
      u.privacy_profile_photo !== 'nobody' &&
      (u.privacy_profile_photo !== 'contacts' || contact.rowCount > 0);
    const canSeeAbout =
      u.privacy_about !== 'nobody' &&
      (u.privacy_about !== 'contacts' || contact.rowCount > 0);
    const canSeeLastSeen =
      u.privacy_last_seen !== 'nobody' &&
      (u.privacy_last_seen !== 'contacts' || contact.rowCount > 0);

    res.json({
      user: {
        ...publicUser(u),
        avatarUrl: canSeePhoto ? u.avatar_url : null,
        about: canSeeAbout ? u.about : '',
        isOnline: canSeeLastSeen ? u.is_online : false,
        lastSeen: canSeeLastSeen ? u.last_seen : null,
        isContact: contact.rowCount > 0,
        isBlocked: blocked.rowCount > 0,
      },
    });
  })
);

export default router;
