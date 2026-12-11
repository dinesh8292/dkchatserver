import { Router } from 'express';
import { newId, query, withTransaction } from '../db.js';
import {
  addSystemMessage,
  CHAT_SELECT,
  getChatForUser,
  getMembership,
  getMessages,
  touchChat,
} from '../queries.js';
import {
  asyncHandler,
  chatRoom,
  generateInviteCode,
  HttpError,
  mapChat,
  mapMessage,
  userRoom,
} from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId = (id) => typeof id === 'string' && UUID_RE.test(id);
const cleanIds = (arr) =>
  [...new Set((Array.isArray(arr) ? arr : []).filter(validId))];

// Builds "$1, $2, ..." for an IN (...) list using the supplied array.
const placeholders = (items) => items.map((_, i) => `$${i + 1}`).join(', ');

function pushChatToUsers(io, chatId, userIds) {
  if (!io) return;
  for (const uid of userIds) {
    io.in(userRoom(uid)).socketsJoin(chatRoom(chatId));
    io.to(userRoom(uid)).emit('chat:new', { chatId });
  }
}

async function isBlocked(a, b) {
  const { rowCount } = await query(
    `SELECT 1 FROM blocked_users
     WHERE (blocker_id = $1 AND blocked_id = $2)
        OR (blocker_id = $2 AND blocked_id = $1)`,
    [a, b]
  );
  return rowCount > 0;
}

async function requireAdmin(chatId, userId) {
  const membership = await getMembership(chatId, userId);
  if (!membership) throw new HttpError(403, 'You are not a member of this chat');
  if (!['owner', 'admin'].includes(membership.role)) {
    throw new HttpError(403, 'Only admins can do that');
  }
  return membership;
}

async function emitSystem(io, chatId, content) {
  const message = await addSystemMessage(chatId, content);
  if (io && message) {
    io.to(chatRoom(chatId)).emit('message:new', message);
  }
}

/* ------------------------------- discover ------------------------------- */

router.get(
  '/discover',
  asyncHandler(async (req, res) => {
    const type = req.query.type === 'community' ? 'community' : 'channel';
    const q = String(req.query.q || '').trim();
    const { rows } = await query(
      `SELECT c.*,
        (SELECT count(*) FROM chat_members m WHERE m.chat_id = c.id) AS member_count,
        EXISTS(SELECT 1 FROM chat_members m WHERE m.chat_id = c.id AND m.user_id = $1) AS joined
       FROM chats c
       WHERE c.type = $2 AND c.is_public = TRUE
         AND ($3 = '' OR c.name LIKE $4 OR COALESCE(c.description,'') LIKE $4)
       ORDER BY member_count DESC, c.created_at DESC
       LIMIT 40`,
      [req.user.id, type, q, `%${q}%`]
    );
    res.json({
      chats: rows.map((c) => ({
        id: c.id,
        type: c.type,
        name: c.name,
        description: c.description,
        avatarUrl: c.avatar_url,
        inviteCode: c.invite_code,
        memberCount: Number(c.member_count),
        joined: Boolean(c.joined),
      })),
    });
  })
);

router.post(
  '/join/:code',
  asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM chats WHERE invite_code = $1', [
      req.params.code,
    ]);
    const chat = rows[0];
    if (!chat) throw new HttpError(404, 'Invite link is invalid');

    const role = chat.type === 'channel' ? 'follower' : 'member';
    await query(
      `INSERT IGNORE INTO chat_members (chat_id, user_id, role)
       VALUES ($1, $2, $3)`,
      [chat.id, req.user.id, role]
    );
    await emitSystem(
      req.app.get('io'),
      chat.id,
      `${req.user.username} joined`
    );
    pushChatToUsers(req.app.get('io'), chat.id, [req.user.id]);
    res.json({ chat: await getChatForUser(chat.id, req.user.id) });
  })
);

/* -------------------------------- listing -------------------------------- */

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `${CHAT_SELECT}
       ORDER BY cm.pinned DESC, COALESCE(lm.created_at, c.created_at) DESC`,
      [req.user.id]
    );
    res.json({ chats: rows.map(mapChat) });
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const type = body.type || 'group';
    const secret = Boolean(body.secret);

    if (!['direct', 'group', 'channel', 'community'].includes(type)) {
      throw new HttpError(400, 'Invalid chat type');
    }
    if (secret && type !== 'direct') {
      throw new HttpError(400, 'Secret chats are one-to-one only');
    }

    if (type === 'direct') {
      const otherId = body.userId;
      if (!validId(otherId)) throw new HttpError(400, 'Pick a user to chat with');
      if (otherId === req.user.id)
        throw new HttpError(400, 'You cannot chat with yourself');
      if (await isBlocked(req.user.id, otherId))
        throw new HttpError(403, 'This user is not available');

      if (secret) {
        const peer = await query(
          'SELECT public_key FROM users WHERE id = $1',
          [otherId]
        );
        if (!peer.rowCount) throw new HttpError(404, 'User not found');
        if (!peer.rows[0].public_key) {
          throw new HttpError(
            409,
            'This contact has not opened dkchat on an updated app yet, so secret chats are unavailable.'
          );
        }
      }

      const existing = await query(
        `SELECT c.id FROM chats c
         JOIN chat_members a ON a.chat_id = c.id AND a.user_id = $1
         JOIN chat_members b ON b.chat_id = c.id AND b.user_id = $2
         WHERE c.type = 'direct' AND c.is_secret = $3 LIMIT 1`,
        [req.user.id, otherId, secret]
      );
      if (existing.rowCount) {
        return res.json({
          chat: await getChatForUser(existing.rows[0].id, req.user.id),
        });
      }

      const chat = await withTransaction(async (client) => {
        const id = newId();
        await client.query(
          `INSERT INTO chats (id, type, name, created_by, is_public, is_secret)
           VALUES ($1, 'direct', NULL, $2, FALSE, $3)`,
          [id, req.user.id, secret]
        );
        const { rows } = await client.query(
          'SELECT * FROM chats WHERE id = $1',
          [id]
        );
        await client.query(
          `INSERT INTO chat_members (chat_id, user_id, role)
           VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
          [id, req.user.id, otherId]
        );
        return rows[0];
      });

      pushChatToUsers(req.app.get('io'), chat.id, [
        req.user.id,
        otherId,
      ]);
      return res.status(201).json({
        chat: await getChatForUser(chat.id, req.user.id),
      });
    }

    const name = String(body.name || '').trim();
    if (name.length < 2) throw new HttpError(400, 'Please enter a name');
    if (name.length > 120) throw new HttpError(400, 'Name is too long');

    let parentId = null;
    if (body.parentId) {
      if (!validId(body.parentId)) throw new HttpError(400, 'Invalid community');
      const parent = await getMembership(body.parentId, req.user.id);
      if (!parent) throw new HttpError(403, 'Join the community first');
      parentId = body.parentId;
    }

    if (body.parentId && type !== 'group') {
      throw new HttpError(400, 'Only groups can belong to a community');
    }

    const inviteCode = generateInviteCode();
    const isPublic =
      typeof body.isPublic === 'boolean'
        ? body.isPublic
        : type === 'channel' || type === 'community';

    const chat = await withTransaction(async (client) => {
      const id = newId();
      await client.query(
        `INSERT INTO chats (id, type, name, description, avatar_url, invite_code, is_public, parent_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          type,
          name,
          body.description ? String(body.description).slice(0, 500) : null,
          body.avatarUrl || null,
          inviteCode,
          isPublic,
          parentId,
          req.user.id,
        ]
      );
      const { rows } = await client.query(
        'SELECT * FROM chats WHERE id = $1',
        [id]
      );
      const c = rows[0];

      let memberIds = cleanIds(body.memberIds).filter(
        (memberId) => memberId !== req.user.id
      );
      if (memberIds.length) {
        const allowed = await client.query(
          `SELECT id FROM users WHERE id IN (${placeholders(memberIds)})`,
          memberIds
        );
        memberIds = allowed.rows.map((r) => r.id);
      }

      const memberRole = type === 'channel' ? 'follower' : 'member';
      await client.query(
        `INSERT INTO chat_members (chat_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [c.id, req.user.id]
      );
      for (const memberId of memberIds) {
        await client.query(
          `INSERT IGNORE INTO chat_members (chat_id, user_id, role)
           VALUES ($1, $2, $3)`,
          [c.id, memberId, memberRole]
        );
      }
      return { chat: c, memberIds };
    });

    const label =
      type === 'group'
        ? 'group'
        : type === 'channel'
          ? 'channel'
          : 'community';
    await emitSystem(
      req.app.get('io'),
      chat.chat.id,
      `${req.user.username} created the ${label} "${name}"`
    );
    pushChatToUsers(req.app.get('io'), chat.chat.id, [
      req.user.id,
      ...chat.memberIds,
    ]);

    res.status(201).json({
      chat: await getChatForUser(chat.chat.id, req.user.id),
    });
  })
);

/* ------------------------------- single chat ----------------------------- */

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const chat = await getChatForUser(req.params.id, req.user.id);
    if (!chat) throw new HttpError(404, 'Chat not found');
    res.json({ chat });
  })
);

router.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const chat = await getChatForUser(req.params.id, req.user.id);
    if (!chat) throw new HttpError(404, 'Chat not found');
    if (chat.type === 'direct')
      throw new HttpError(400, 'Direct chats cannot be edited');
    await requireAdmin(chat.id, req.user.id);

    const { name, description, avatarUrl, isPublic } = req.body || {};
    await query(
      `UPDATE chats SET
         name = COALESCE($2, name),
         description = COALESCE($3, description),
         avatar_url = COALESCE($4, avatar_url),
         is_public = COALESCE($5, is_public),
         updated_at = now()
       WHERE id = $1`,
      [
        chat.id,
        name !== undefined ? String(name).trim().slice(0, 120) : null,
        description !== undefined ? String(description).slice(0, 500) : null,
        avatarUrl !== undefined ? avatarUrl : null,
        typeof isPublic === 'boolean' ? isPublic : null,
      ]
    );

    const updated = await getChatForUser(chat.id, req.user.id);
    req.app.get('io')?.to(chatRoom(chat.id)).emit('chat:updated', updated);
    res.json({ chat: updated });
  })
);

router.put(
  '/:id/settings',
  asyncHandler(async (req, res) => {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) throw new HttpError(404, 'Chat not found');
    const { muted, pinned, archived } = req.body || {};
    await query(
      `UPDATE chat_members SET
         muted = COALESCE($3, muted),
         pinned = COALESCE($4, pinned),
         archived = COALESCE($5, archived)
       WHERE chat_id = $1 AND user_id = $2`,
      [
        req.params.id,
        req.user.id,
        typeof muted === 'boolean' ? muted : null,
        typeof pinned === 'boolean' ? pinned : null,
        typeof archived === 'boolean' ? archived : null,
      ]
    );
    res.json({
      chat: await getChatForUser(req.params.id, req.user.id),
    });
  })
);

/* -------------------------------- members -------------------------------- */

router.post(
  '/:id/members',
  asyncHandler(async (req, res) => {
    const chat = await getChatForUser(req.params.id, req.user.id);
    if (!chat) throw new HttpError(404, 'Chat not found');
    if (chat.type === 'direct')
      throw new HttpError(400, 'Cannot add members to a direct chat');

    let userIds = cleanIds(req.body?.userIds);
    if (!userIds.length) throw new HttpError(400, 'Choose users to add');

    const selfFollow =
      userIds.length === 1 &&
      userIds[0] === req.user.id &&
      chat.type === 'channel' &&
      chat.isPublic;

    if (!selfFollow) await requireAdmin(chat.id, req.user.id);

    const allowed = await query(
      `SELECT id FROM users WHERE id IN (${placeholders(userIds)})`,
      userIds
    );
    userIds = allowed.rows.map((r) => r.id);
    if (!userIds.length) throw new HttpError(404, 'No valid users found');

    const role = chat.type === 'channel' ? 'follower' : 'member';
    for (const userId of userIds) {
      await query(
        `INSERT IGNORE INTO chat_members (chat_id, user_id, role)
         VALUES ($1, $2, $3)`,
        [chat.id, userId, role]
      );
    }

    pushChatToUsers(req.app.get('io'), chat.id, userIds);
    req.app.get('io')?.to(chatRoom(chat.id)).emit('chat:members', {
      chatId: chat.id,
      added: userIds,
    });
    res.json({ chat: await getChatForUser(chat.id, req.user.id) });
  })
);

router.delete(
  '/:id/members/:userId',
  asyncHandler(async (req, res) => {
    const chat = await getChatForUser(req.params.id, req.user.id);
    if (!chat) throw new HttpError(404, 'Chat not found');
    if (chat.type === 'direct')
      throw new HttpError(400, 'Direct chats cannot be left');

    const targetId = req.params.userId;
    const isSelf = targetId === req.user.id;
    if (!isSelf) await requireAdmin(chat.id, req.user.id);

    await query('DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2', [
      chat.id,
      targetId,
    ]);

    let chatDeleted = false;
    if (chat.type === 'group' || chat.type === 'community') {
      const remaining = await query(
        `SELECT user_id FROM chat_members WHERE chat_id = $1
         ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'member' THEN 1 ELSE 2 END,
                  joined_at ASC LIMIT 1`,
        [chat.id]
      );
      if (remaining.rowCount) {
        await query(
          `UPDATE chat_members SET role = 'owner'
           WHERE chat_id = $1 AND user_id = $2 AND role <> 'owner'`,
          [chat.id, remaining.rows[0].user_id]
        );
      } else {
        await query('DELETE FROM chats WHERE id = $1', [chat.id]);
        chatDeleted = true;
      }
    }

    const io = req.app.get('io');
    if (io) {
      io.in(userRoom(targetId)).socketsLeave(chatRoom(chat.id));
      io.to(userRoom(targetId)).emit('chat:removed', { chatId: chat.id });
      io.to(chatRoom(chat.id)).emit('chat:members', {
        chatId: chat.id,
        removed: targetId,
      });
    }
    if (chat.type === 'group' && targetId !== req.user.id && !chatDeleted) {
      await emitSystem(io, chat.id, `${req.params.userId} was removed`);
    }
    res.json({ ok: true });
  })
);

router.post(
  '/:id/leave',
  asyncHandler(async (req, res) => {
    const chat = await getChatForUser(req.params.id, req.user.id);
    if (!chat) throw new HttpError(404, 'Chat not found');
    if (chat.type === 'direct')
      throw new HttpError(400, 'Direct chats cannot be left');

    await query('DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2', [
      chat.id,
      req.user.id,
    ]);

    let chatDeleted = false;
    if (chat.type === 'group' || chat.type === 'community') {
      // MySQL cannot read the same table it updates in a subquery, so pick the
      // next owner in a separate statement (mirrors DELETE /members/:userId).
      const remaining = await query(
        `SELECT user_id FROM chat_members WHERE chat_id = $1
         ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'member' THEN 1 ELSE 2 END,
                  joined_at ASC LIMIT 1`,
        [chat.id]
      );
      if (remaining.rowCount) {
        await query(
          `UPDATE chat_members SET role = 'owner'
           WHERE chat_id = $1 AND user_id = $2 AND role <> 'owner'`,
          [chat.id, remaining.rows[0].user_id]
        );
      } else {
        await query('DELETE FROM chats WHERE id = $1', [chat.id]);
        chatDeleted = true;
      }
    }

    const io = req.app.get('io');
    if (io) {
      io.in(userRoom(req.user.id)).socketsLeave(chatRoom(chat.id));
      io.to(userRoom(req.user.id)).emit('chat:removed', { chatId: chat.id });
    }
    // The chat row is gone when the last member leaves, so it cannot hold a
    // system message any more.
    if (!chatDeleted) await emitSystem(io, chat.id, `${req.user.username} left`);
    res.json({ ok: true });
  })
);

/* ------------------------------ read / messages -------------------------- */

router.post(
  '/:id/read',
  asyncHandler(async (req, res) => {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) throw new HttpError(404, 'Chat not found');

    const user = (
      await query('SELECT read_receipts FROM users WHERE id = $1', [
        req.user.id,
      ])
    ).rows[0];

    const readAt = new Date().toISOString();
    await query(
      'UPDATE chat_members SET last_read_at = now() WHERE chat_id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );

    if (user?.read_receipts !== false) {
      await query(
        `INSERT IGNORE INTO message_reads (message_id, user_id, read_at)
         SELECT m.id, $2, now() FROM messages m
         WHERE m.chat_id = $1 AND (m.sender_id IS NULL OR m.sender_id <> $2)
           AND NOT m.deleted_for_everyone`,
        [req.params.id, req.user.id]
      );
      req.app.get('io')?.to(chatRoom(req.params.id)).emit('message:read', {
        chatId: req.params.id,
        userId: req.user.id,
        readAt,
      });
    }

    res.json({ ok: true });
  })
);

router.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) throw new HttpError(404, 'Chat not found');
    const result = await getMessages(req.params.id, req.user.id, {
      before: req.query.before,
      limit: req.query.limit,
    });
    res.json(result);
  })
);

router.get(
  '/:id/media',
  asyncHandler(async (req, res) => {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) throw new HttpError(404, 'Chat not found');
    const { rows } = await query(
      `SELECT m.*, u.name AS sender_name, u.username AS sender_username, u.avatar_url AS sender_avatar
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = $1 AND NOT m.deleted_for_everyone
         AND m.type IN ('image','video','audio','voice','document','gif')
       ORDER BY m.created_at DESC LIMIT 60`,
      [req.params.id]
    );
    res.json({ messages: rows.map(mapMessage) });
  })
);

router.get(
  '/:id/search',
  asyncHandler(async (req, res) => {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) throw new HttpError(404, 'Chat not found');
    const q = String(req.query.q || '').trim();
    if (q.length < 1) return res.json({ messages: [] });
    const { rows } = await query(
      `SELECT m.*, u.name AS sender_name, u.username AS sender_username, u.avatar_url AS sender_avatar
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = $1 AND NOT m.deleted_for_everyone
         AND m.content LIKE $2
         AND NOT EXISTS (SELECT 1 FROM message_deletes d WHERE d.message_id = m.id AND d.user_id = $3)
       ORDER BY m.created_at DESC LIMIT 50`,
      [req.params.id, `%${q}%`, req.user.id]
    );
    res.json({ messages: rows.map(mapMessage) });
  })
);

router.get(
  '/:id/starred',
  asyncHandler(async (req, res) => {
    const membership = await getMembership(req.params.id, req.user.id);
    if (!membership) throw new HttpError(404, 'Chat not found');
    const { rows } = await query(
      `SELECT m.*, u.name AS sender_name, u.username AS sender_username, u.avatar_url AS sender_avatar
       FROM message_stars s
       JOIN messages m ON m.id = s.message_id
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE s.user_id = $1 AND m.chat_id = $2
       ORDER BY m.created_at DESC LIMIT 100`,
      [req.user.id, req.params.id]
    );
    res.json({ messages: rows.map(mapMessage) });
  })
);

export default router;
