import { Router } from 'express';
import { newId, query, withTransaction } from '../db.js';
import {
  getChatForUser,
  getMembership,
  getMessageById,
  MESSAGE_SELECT,
  touchChat,
} from '../queries.js';
import {
  asyncHandler,
  canPost,
  chatRoom,
  HttpError,
  mapMessage,
  parseJson,
  userRoom,
} from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

const cleanText = (v, max = 10000) =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

async function blocked(a, b) {
  const { rowCount } = await query(
    `SELECT 1 FROM blocked_users
     WHERE (blocker_id = $1 AND blocked_id = $2)
        OR (blocker_id = $2 AND blocked_id = $1)`,
    [a, b]
  );
  return rowCount > 0;
}

router.post(
  '/chats/:id/messages',
  asyncHandler(async (req, res) => {
    const chat = await getChatForUser(req.params.id, req.user.id);
    if (!chat) throw new HttpError(404, 'Chat not found');

    if (!canPost(chat.type, chat.role)) {
      throw new HttpError(403, 'Only channel admins can post here');
    }

    if (chat.type === 'direct' && chat.otherUser) {
      if (await blocked(req.user.id, chat.otherUser.id)) {
        throw new HttpError(403, 'You cannot message this user');
      }
    }

    const body = req.body || {};
    const type = body.type || 'text';
    const allowedTypes = [
      'text',
      'image',
      'video',
      'audio',
      'voice',
      'document',
      'gif',
      'sticker',
      'location',
      'contact',
      'poll',
    ];
    if (!allowedTypes.includes(type)) throw new HttpError(400, 'Invalid message type');

    // Secret chats only carry opaque ciphertext. The server validates the
    // envelope shape but can never read the plaintext.
    if (chat.isSecret) {
      if (type !== 'text') {
        throw new HttpError(400, 'Secret chats only support text messages');
      }
      if (!body.encrypted) {
        throw new HttpError(400, 'Secret chat messages must be encrypted');
      }
      if (
        !body.content ||
        typeof body.content !== 'string' ||
        body.content.length > 6000
      ) {
        throw new HttpError(400, 'Encrypted message is too large');
      }
      let envelope;
      try {
        envelope = JSON.parse(body.content);
      } catch {
        throw new HttpError(400, 'Invalid encrypted message');
      }
      if (
        envelope?.v !== 2 ||
        !/^[0-9a-f]{48}$/.test(envelope.n || '') ||
        !/^[0-9a-f]+$/.test(envelope.c || '') ||
        !/^[0-9a-f]{64}$/.test(envelope.pk || '')
      ) {
        throw new HttpError(400, 'Invalid encrypted message');
      }
    }

    let content = cleanText(body.content);
    let mediaUrl = body.mediaUrl || null;
    let mediaName = body.mediaName || null;
    let mediaSize = Number(body.mediaSize) || null;
    let mimeType = body.mimeType || null;
    let duration = Number(body.duration) || null;
    let latitude = null;
    let longitude = null;
    let replyTo = body.replyTo || null;

    if (type === 'text' && !content) {
      throw new HttpError(400, 'Message cannot be empty');
    }
    if (['image', 'video', 'audio', 'voice', 'document', 'gif', 'sticker'].includes(type)) {
      if (!mediaUrl) throw new HttpError(400, 'Missing attachment');
    }
    if (type === 'location') {
      latitude = Number(body.latitude);
      longitude = Number(body.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        throw new HttpError(400, 'Invalid location');
      }
      content = content || 'Shared location';
    }
    if (type === 'poll') {
      const question = cleanText(body.poll?.question, 300);
      const options = Array.isArray(body.poll?.options)
        ? body.poll.options.map((o) => cleanText(o, 120)).filter(Boolean)
        : [];
      if (!question || options.length < 2) {
        throw new HttpError(400, 'A poll needs a question and 2 options');
      }
      if (options.length > 12) throw new HttpError(400, 'Too many poll options');
      content = question;
      body.poll = {
        question,
        options,
        multiple: Boolean(body.poll?.multiple),
      };
    }
    if (type === 'contact') {
      if (!content) throw new HttpError(400, 'Contact details are required');
    }

    if (replyTo) {
      const replied = await query(
        'SELECT id FROM messages WHERE id = $1 AND chat_id = $2',
        [replyTo, chat.id]
      );
      if (!replied.rowCount) replyTo = null;
    }

    const message = await withTransaction(async (client) => {
      const id = newId();
      await client.query(
        `INSERT INTO messages
          (id, chat_id, sender_id, type, content, encrypted, media_url, media_name, media_size,
           mime_type, duration, latitude, longitude, reply_to, forwarded)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          id,
          chat.id,
          req.user.id,
          type,
          content || null,
          Boolean(body.encrypted),
          mediaUrl,
          mediaName,
          mediaSize,
          mimeType,
          duration,
          latitude,
          longitude,
          replyTo,
          Boolean(body.forwarded),
        ]
      );

      if (type === 'poll') {
        await client.query(
          'INSERT INTO polls (message_id, question, options, multiple) VALUES ($1,$2,$3,$4)',
          [
            id,
            body.poll.question,
            JSON.stringify(body.poll.options),
            body.poll.multiple,
          ]
        );
      }
      return id;
    });

    await touchChat(chat.id);
    const mapped = await getMessageById(message);
    req.app.get('io')?.to(chatRoom(chat.id)).emit('message:new', mapped);
    res.status(201).json({ message: mapped });
  })
);

router.put(
  '/messages/:id',
  asyncHandler(async (req, res) => {
    const found = await query('SELECT * FROM messages WHERE id = $1', [
      req.params.id,
    ]);
    const row = found.rows[0];
    if (!row) throw new HttpError(404, 'Message not found');
    if (row.sender_id !== req.user.id)
      throw new HttpError(403, 'You can only edit your own messages');
    if (row.deleted_for_everyone)
      throw new HttpError(400, 'This message was deleted');
    if (!['text', 'location', 'contact'].includes(row.type))
      throw new HttpError(400, 'This message cannot be edited');
    const parentChat = await getChatForUser(row.chat_id, req.user.id);
    if (parentChat?.isSecret)
      throw new HttpError(400, 'Messages in secret chats cannot be edited');

    const content = cleanText(req.body?.content);
    if (!content) throw new HttpError(400, 'Message cannot be empty');

    await query(
      'UPDATE messages SET content = $2, edited_at = now() WHERE id = $1',
      [row.id, content]
    );
    const updated = await getMessageById(row.id);
    req.app.get('io')?.to(chatRoom(row.chat_id)).emit('message:updated', updated);
    res.json({ message: updated });
  })
);

router.delete(
  '/messages/:id',
  asyncHandler(async (req, res) => {
    const found = await query('SELECT * FROM messages WHERE id = $1', [
      req.params.id,
    ]);
    const row = found.rows[0];
    if (!row) throw new HttpError(404, 'Message not found');
    const membership = await getMembership(row.chat_id, req.user.id);
    if (!membership) throw new HttpError(403, 'Not a member');

    const scope = req.query.scope === 'everyone' ? 'everyone' : 'me';

    if (scope === 'me') {
      await query(
        `INSERT IGNORE INTO message_deletes (message_id, user_id)
         VALUES ($1, $2)`,
        [row.id, req.user.id]
      );
      req.app.get('io')?.to(userRoom(req.user.id)).emit('message:deleted', {
        id: row.id,
        chatId: row.chat_id,
        forEveryone: false,
      });
      return res.json({ ok: true });
    }

    const isSender = row.sender_id === req.user.id;
    const isAdmin = ['owner', 'admin'].includes(membership.role);
    if (!isSender && !isAdmin)
      throw new HttpError(403, 'You cannot delete this message');

    await query(
      `UPDATE messages SET deleted_for_everyone = TRUE, content = NULL,
         media_url = NULL, media_name = NULL, media_size = NULL, mime_type = NULL
       WHERE id = $1`,
      [row.id]
    );
    const io = req.app.get('io');
    io?.to(chatRoom(row.chat_id)).emit('message:deleted', {
      id: row.id,
      chatId: row.chat_id,
      forEveryone: true,
    });
    res.json({ ok: true });
  })
);

router.post(
  '/messages/:id/react',
  asyncHandler(async (req, res) => {
    const emoji = String(req.body?.emoji || '').slice(0, 16);
    if (!emoji) throw new HttpError(400, 'Emoji is required');
    const found = await query('SELECT * FROM messages WHERE id = $1', [
      req.params.id,
    ]);
    const row = found.rows[0];
    if (!row) throw new HttpError(404, 'Message not found');
    const membership = await getMembership(row.chat_id, req.user.id);
    if (!membership) throw new HttpError(403, 'Not a member');

    const existing = await query(
      'SELECT emoji FROM message_reactions WHERE message_id = $1 AND user_id = $2',
      [row.id, req.user.id]
    );
    if (existing.rows[0]?.emoji === emoji) {
      await query(
        'DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2',
        [row.id, req.user.id]
      );
    } else {
      await query(
        `INSERT INTO message_reactions (message_id, user_id, emoji)
         VALUES ($1, $2, $3)
         ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), created_at = now()`,
        [row.id, req.user.id, emoji]
      );
    }
    const { rows } = await query(
      `SELECT JSON_ARRAYAGG(JSON_OBJECT('userId', user_id, 'emoji', emoji)) AS reactions
       FROM message_reactions WHERE message_id = $1`,
      [row.id]
    );
    const reactions = parseJson(rows[0].reactions) || [];
    req.app.get('io')?.to(chatRoom(row.chat_id)).emit('message:reaction', {
      messageId: row.id,
      chatId: row.chat_id,
      reactions,
    });
    res.json({ reactions });
  })
);

router.post(
  '/messages/:id/star',
  asyncHandler(async (req, res) => {
    const found = await query('SELECT * FROM messages WHERE id = $1', [
      req.params.id,
    ]);
    const row = found.rows[0];
    if (!row) throw new HttpError(404, 'Message not found');
    if (!(await getMembership(row.chat_id, req.user.id)))
      throw new HttpError(403, 'Not a member');
    await query(
      `INSERT IGNORE INTO message_stars (message_id, user_id) VALUES ($1, $2)`,
      [row.id, req.user.id]
    );
    res.json({ ok: true, starred: true });
  })
);

router.delete(
  '/messages/:id/star',
  asyncHandler(async (req, res) => {
    await query(
      'DELETE FROM message_stars WHERE message_id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );
    res.json({ ok: true, starred: false });
  })
);

router.post(
  '/messages/:id/vote',
  asyncHandler(async (req, res) => {
    const optionIndex = Number(req.body?.optionIndex);
    const found = await query('SELECT * FROM messages WHERE id = $1', [
      req.params.id,
    ]);
    const row = found.rows[0];
    if (!row) throw new HttpError(404, 'Message not found');
    if (!(await getMembership(row.chat_id, req.user.id)))
      throw new HttpError(403, 'Not a member');
    const poll = await query('SELECT * FROM polls WHERE message_id = $1', [
      row.id,
    ]);
    if (!poll.rowCount) throw new HttpError(400, 'Not a poll');
    const options = parseJson(poll.rows[0].options) || [];
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= options.length) {
      throw new HttpError(400, 'Invalid option');
    }

    if (!poll.rows[0].multiple) {
      await query(
        'DELETE FROM poll_votes WHERE message_id = $1 AND user_id = $2',
        [row.id, req.user.id]
      );
    }
    await query(
      `INSERT IGNORE INTO poll_votes (message_id, user_id, option_index)
       VALUES ($1, $2, $3)`,
      [row.id, req.user.id, optionIndex]
    );

    const { rows } = await query(
      `SELECT JSON_ARRAYAGG(JSON_OBJECT('userId', user_id, 'optionIndex', option_index)) AS votes
       FROM poll_votes WHERE message_id = $1`,
      [row.id]
    );
    const votes = parseJson(rows[0].votes) || [];
    req.app.get('io')?.to(chatRoom(row.chat_id)).emit('poll:vote', {
      messageId: row.id,
      chatId: row.chat_id,
      votes,
    });
    res.json({ votes });
  })
);

router.post(
  '/messages/forward',
  asyncHandler(async (req, res) => {
    const messageIds = Array.isArray(req.body?.messageIds)
      ? req.body.messageIds.slice(0, 20)
      : [];
    const chatIds = Array.isArray(req.body?.chatIds)
      ? req.body.chatIds.slice(0, 20)
      : [];
    if (!messageIds.length || !chatIds.length)
      throw new HttpError(400, 'Choose messages and chats');

    let created = 0;
    for (const messageId of messageIds) {
      const source = (
        await query('SELECT * FROM messages WHERE id = $1', [messageId])
      ).rows[0];
      if (!source) continue;
      if (!(await getMembership(source.chat_id, req.user.id))) continue;
      if (source.deleted_for_everyone) continue;
      // Secret chats leave no copy behind: their ciphertext belongs to the two
      // devices that share the key, so it cannot be forwarded anywhere.
      if (source.encrypted) continue;
      const poll = (
        await query('SELECT * FROM polls WHERE message_id = $1', [messageId])
      ).rows[0];

      for (const chatId of chatIds) {
        const chat = await getChatForUser(chatId, req.user.id);
        if (!chat || !canPost(chat.type, chat.role)) continue;
        if (chat.isSecret) continue;
        const id = newId();
        await query(
          `INSERT INTO messages
            (id, chat_id, sender_id, type, content, media_url, media_name, media_size,
             mime_type, duration, latitude, longitude, forwarded)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,TRUE)`,
          [
            id,
            chatId,
            req.user.id,
            source.type,
            source.content,
            source.media_url,
            source.media_name,
            source.media_size,
            source.mime_type,
            source.duration,
            source.latitude,
            source.longitude,
          ]
        );
        if (poll) {
          await query(
            'INSERT INTO polls (message_id, question, options, multiple) VALUES ($1,$2,$3,$4)',
            [
              id,
              poll.question,
              JSON.stringify(parseJson(poll.options) || []),
              poll.multiple,
            ]
          );
        }
        const mapped = await getMessageById(id);
        req.app
          .get('io')
          ?.to(chatRoom(chatId))
          .emit('message:new', mapped);
        created += 1;
      }
    }
    res.json({ created });
  })
);

router.get(
  '/search',
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ messages: [] });
    const { rows } = await query(
      `${MESSAGE_SELECT}
       WHERE m.content LIKE $2
         AND m.encrypted = 0
         AND EXISTS (SELECT 1 FROM chat_members cm WHERE cm.chat_id = m.chat_id AND cm.user_id = $1)
         AND NOT m.deleted_for_everyone
         AND NOT EXISTS (SELECT 1 FROM message_deletes d WHERE d.message_id = m.id AND d.user_id = $1)
       ORDER BY m.created_at DESC LIMIT 50`,
      [req.user.id, `%${q}%`]
    );
    res.json({ messages: rows.map(mapMessage) });
  })
);

export default router;
