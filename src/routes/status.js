import { Router } from 'express';
import { newId, query } from '../db.js';
import { asyncHandler, HttpError, parseJson } from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';
import { upload } from './uploads.js';

const router = Router();
router.use(requireAuth);

const mapStatus = (s) => ({
  id: s.id,
  userId: s.user_id,
  type: s.type,
  content: s.content,
  mediaUrl: s.media_url,
  background: s.background,
  privacy: s.privacy,
  createdAt: s.created_at,
  expiresAt: s.expires_at,
  viewed: Boolean(s.viewed),
  views: Number(s.views || 0),
  reactions: parseJson(s.reactions) || [],
  user: {
    id: s.user_id,
    name: s.user_name,
    username: s.username,
    avatarUrl: s.user_avatar,
  },
});

const STATUS_SELECT = `
SELECT s.*, u.name AS user_name, u.username, u.avatar_url AS user_avatar,
  EXISTS(SELECT 1 FROM status_views v WHERE v.status_id = s.id AND v.viewer_id = $1) AS viewed,
  (SELECT count(*) FROM status_views v WHERE v.status_id = s.id) AS views,
  (SELECT JSON_ARRAYAGG(JSON_OBJECT('userId', r.user_id, 'emoji', r.emoji))
     FROM status_reactions r WHERE r.status_id = s.id) AS reactions
FROM statuses s
JOIN users u ON u.id = s.user_id
`;

router.get(
  '/feed',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `${STATUS_SELECT}
       WHERE s.expires_at > now()
         AND (
           s.user_id = $1
           OR s.privacy = 'everyone'
           OR (s.privacy = 'contacts' AND EXISTS(
             SELECT 1 FROM contacts c WHERE c.owner_id = $1 AND c.contact_id = s.user_id
           ))
         )
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_id = s.user_id)
              OR (b.blocker_id = s.user_id AND b.blocked_id = $1)
         )
       ORDER BY s.created_at ASC`,
      [req.user.id]
    );

    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.user_id)) {
        groups.set(row.user_id, {
          user: {
            id: row.user_id,
            name: row.user_name,
            username: row.username,
            avatarUrl: row.user_avatar,
          },
          statuses: [],
          latestAt: row.created_at,
          isMine: row.user_id === req.user.id,
        });
      }
      const group = groups.get(row.user_id);
      group.statuses.push(mapStatus(row));
      group.latestAt = row.created_at;
    }

    const list = [...groups.values()].sort((a, b) => {
      if (a.isMine !== b.isMine) return a.isMine ? -1 : 1;
      return new Date(b.latestAt) - new Date(a.latestAt);
    });
    res.json({ groups: list });
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const content = String(req.body?.content || '').trim().slice(0, 700);
    if (!content) throw new HttpError(400, 'Write something for your status');
    const background = String(req.body?.background || 'emerald').slice(0, 40);
    const privacy = ['contacts', 'everyone', 'nobody'].includes(
      req.body?.privacy
    )
      ? req.body.privacy
      : 'contacts';

    const id = newId();
    await query(
      `INSERT INTO statuses (id, user_id, type, content, background, privacy)
       VALUES ($1, $2, 'text', $3, $4, $5)`,
      [id, req.user.id, content, background, privacy]
    );
    req.app.get('io')?.emit('status:new', {
      userId: req.user.id,
      statusId: id,
    });
    res.status(201).json({ id });
  })
);

router.post(
  '/upload',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new HttpError(400, 'No file uploaded');
    const type = req.file.mimetype.startsWith('video/') ? 'video' : 'image';
    const content = String(req.body?.content || '').trim().slice(0, 700) || null;
    const privacy = ['contacts', 'everyone', 'nobody'].includes(
      req.body?.privacy
    )
      ? req.body.privacy
      : 'contacts';
    const url = `/uploads/${req.file.filename}`;
    const id = newId();
    await query(
      `INSERT INTO statuses (id, user_id, type, content, media_url, privacy)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, req.user.id, type, content, url, privacy]
    );
    req.app.get('io')?.emit('status:new', {
      userId: req.user.id,
      statusId: id,
    });
    res.status(201).json({ id, url });
  })
);

router.post(
  '/:id/view',
  asyncHandler(async (req, res) => {
    const status = (
      await query('SELECT * FROM statuses WHERE id = $1', [req.params.id])
    ).rows[0];
    if (!status) throw new HttpError(404, 'Status not found');
    await query(
      `INSERT IGNORE INTO status_views (status_id, viewer_id) VALUES ($1, $2)`,
      [status.id, req.user.id]
    );
    if (status.user_id !== req.user.id) {
      req.app.get('io')?.to(`user:${status.user_id}`).emit('status:viewed', {
        statusId: status.id,
        viewer: { id: req.user.id },
      });
    }
    const count = await query(
      'SELECT count(*) AS count FROM status_views WHERE status_id = $1',
      [status.id]
    );
    res.json({ ok: true, views: Number(count.rows[0].count) });
  })
);

router.post(
  '/:id/react',
  asyncHandler(async (req, res) => {
    const emoji = String(req.body?.emoji || '').slice(0, 16);
    if (!emoji) throw new HttpError(400, 'Emoji required');
    const status = (
      await query('SELECT * FROM statuses WHERE id = $1', [req.params.id])
    ).rows[0];
    if (!status) throw new HttpError(404, 'Status not found');
    await query(
      `INSERT INTO status_reactions (status_id, user_id, emoji)
       VALUES ($1, $2, $3)
       ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), created_at = now()`,
      [status.id, req.user.id, emoji]
    );
    req.app.get('io')?.to(`user:${status.user_id}`).emit('status:reaction', {
      statusId: status.id,
      userId: req.user.id,
      emoji,
    });
    res.json({ ok: true });
  })
);

router.get(
  '/:id/viewers',
  asyncHandler(async (req, res) => {
    const status = (
      await query('SELECT * FROM statuses WHERE id = $1', [req.params.id])
    ).rows[0];
    if (!status) throw new HttpError(404, 'Status not found');
    if (status.user_id !== req.user.id)
      throw new HttpError(403, 'Only the owner can see viewers');
    const { rows } = await query(
      `SELECT u.id, u.name, u.username, u.avatar_url, v.viewed_at
       FROM status_views v JOIN users u ON u.id = v.viewer_id
       WHERE v.status_id = $1 ORDER BY v.viewed_at DESC`,
      [status.id]
    );
    res.json({
      viewers: rows.map((v) => ({
        id: v.id,
        name: v.name,
        username: v.username,
        avatarUrl: v.avatar_url,
        viewedAt: v.viewed_at,
      })),
    });
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const status = (
      await query('SELECT * FROM statuses WHERE id = $1', [req.params.id])
    ).rows[0];
    if (!status) throw new HttpError(404, 'Status not found');
    if (status.user_id !== req.user.id)
      throw new HttpError(403, 'You can only delete your own status');
    await query('DELETE FROM statuses WHERE id = $1', [status.id]);
    req.app.get('io')?.emit('status:deleted', {
      userId: req.user.id,
      statusId: status.id,
    });
    res.json({ ok: true });
  })
);

export default router;
