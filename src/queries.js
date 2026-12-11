import { newId, query } from './db.js';
import { mapChat, mapMessage } from './helpers.js';

export const CHAT_SELECT = `
SELECT c.*, cm.role, cm.muted, cm.pinned, cm.archived, cm.last_read_at,
  $1 AS viewer_id,
  (SELECT JSON_ARRAYAGG(JSON_OBJECT(
      'id', u.id,
      'username', u.username,
      'name', u.name,
      'avatarUrl', u.avatar_url,
      'isOnline', u.is_online,
      'lastSeen', DATE_FORMAT(u.last_seen, '%Y-%m-%dT%H:%i:%s.000Z'),
      'role', cm2.role
    ))
   FROM chat_members cm2
   JOIN users u ON u.id = cm2.user_id
   WHERE cm2.chat_id = c.id) AS members,
  (SELECT COUNT(*) FROM chat_members cm3 WHERE cm3.chat_id = c.id) AS member_count,
  lm.id AS last_message_id,
  lm.sender_id AS last_message_sender,
  lm.type AS last_message_type,
  lm.content AS last_message_content,
  lm.encrypted AS last_message_encrypted,
  lm.media_name AS last_message_name,
  lm.created_at AS last_message_created_at,
  lm.deleted_for_everyone AS last_message_deleted,
  lu.name AS last_message_sender_name,
  (SELECT COUNT(*) FROM messages um
    WHERE um.chat_id = c.id
      AND um.created_at > cm.last_read_at
      AND (um.sender_id IS NULL OR um.sender_id <> $1)
      AND NOT um.deleted_for_everyone
      AND NOT EXISTS (
        SELECT 1 FROM message_deletes d
        WHERE d.message_id = um.id AND d.user_id = $1
      )
  ) AS unread_count
FROM chats c
JOIN chat_members cm ON cm.chat_id = c.id AND cm.user_id = $1
LEFT JOIN (
  SELECT * FROM (
    SELECT m.*,
      ROW_NUMBER() OVER (PARTITION BY m.chat_id ORDER BY m.created_at DESC) AS rn
    FROM messages m
    WHERE NOT m.deleted_for_everyone
      AND NOT EXISTS (
        SELECT 1 FROM message_deletes d
        WHERE d.message_id = m.id AND d.user_id = $1
      )
  ) ranked
  WHERE ranked.rn = 1
) lm ON lm.chat_id = c.id
LEFT JOIN users lu ON lu.id = lm.sender_id
`;

export const MESSAGE_SELECT = `
SELECT m.*,
  u.name AS sender_name,
  u.username AS sender_username,
  u.avatar_url AS sender_avatar,
  rm.id AS reply_id,
  rm.content AS reply_content,
  rm.type AS reply_type,
  rm.encrypted AS reply_encrypted,
  ru.name AS reply_sender_name,
  (SELECT JSON_ARRAYAGG(JSON_OBJECT('userId', r.user_id, 'emoji', r.emoji))
    FROM message_reactions r WHERE r.message_id = m.id) AS reactions,
  (SELECT JSON_ARRAYAGG(r.user_id) FROM message_reads r WHERE r.message_id = m.id) AS read_by,
  (SELECT JSON_ARRAYAGG(s.user_id) FROM message_stars s WHERE s.message_id = m.id) AS starred_by,
  p.question AS poll_question,
  p.options AS poll_options,
  p.multiple AS poll_multiple,
  (SELECT JSON_ARRAYAGG(JSON_OBJECT('userId', v.user_id, 'optionIndex', v.option_index))
    FROM poll_votes v WHERE v.message_id = m.id) AS poll_votes
FROM messages m
LEFT JOIN users u ON u.id = m.sender_id
LEFT JOIN messages rm ON rm.id = m.reply_to
LEFT JOIN users ru ON ru.id = rm.sender_id
LEFT JOIN polls p ON p.message_id = m.id
`;

export async function getChatForUser(chatId, userId) {
  const { rows } = await query(`${CHAT_SELECT} WHERE c.id = $2`, [
    userId,
    chatId,
  ]);
  return rows[0] ? mapChat(rows[0]) : null;
}

export async function getMessageById(messageId) {
  const { rows } = await query(`${MESSAGE_SELECT} WHERE m.id = $1`, [
    messageId,
  ]);
  return rows[0] ? mapMessage(rows[0]) : null;
}

export async function getMessages(chatId, userId, { before, limit = 40 } = {}) {
  const max = Math.min(Math.max(Number(limit) || 40, 1), 100);
  const params = [chatId, userId];
  let beforeClause = '';
  if (before) {
    params.push(before);
    beforeClause = `AND m.created_at < $3`;
  }
  params.push(max + 1);

  const { rows } = await query(
    `${MESSAGE_SELECT}
     WHERE m.chat_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM message_deletes d
         WHERE d.message_id = m.id AND d.user_id = $2
       )
       ${beforeClause}
     ORDER BY m.created_at DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = rows.length > max;
  const slice = hasMore ? rows.slice(0, max) : rows;
  return {
    messages: slice.map(mapMessage).reverse(),
    hasMore,
  };
}

export async function getMembership(chatId, userId) {
  const { rows } = await query(
    'SELECT * FROM chat_members WHERE chat_id = $1 AND user_id = $2',
    [chatId, userId]
  );
  return rows[0] || null;
}

export async function touchChat(chatId) {
  await query('UPDATE chats SET updated_at = now() WHERE id = $1', [chatId]);
}

export async function addSystemMessage(chatId, content) {
  const id = newId();
  await query(
    `INSERT INTO messages (id, chat_id, sender_id, type, content)
     VALUES ($1, $2, NULL, 'system', $3)`,
    [id, chatId, content]
  );
  return getMessageById(id);
}
