import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from './config.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export const chatRoom = (chatId) => `chat:${chatId}`;
export const userRoom = (userId) => `user:${userId}`;

export const generateInviteCode = () =>
  crypto.randomBytes(9).toString('base64url');

/**
 * Aggregated JSON columns come back as arrays/objects from mysql2, but older
 * drivers (and some MySQL builds) hand back a string or Buffer. Normalise them
 * so the API always returns real JSON.
 */
export function parseJson(value) {
  if (value == null) return value;
  if (Buffer.isBuffer(value)) {
    try {
      return JSON.parse(value.toString('utf8'));
    } catch {
      return null;
    }
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

export const signToken = (user) =>
  jwt.sign({ sub: user.id, username: user.username }, config.jwtSecret, {
    expiresIn: config.tokenTtl,
  });

export function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '');
}

export function fullUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    phone: u.phone,
    name: u.name,
    about: u.about,
    avatarUrl: u.avatar_url,
    isOnline: u.is_online,
    lastSeen: u.last_seen,
    privacyLastSeen: u.privacy_last_seen,
    privacyProfilePhoto: u.privacy_profile_photo,
    privacyAbout: u.privacy_about,
    privacyStatus: u.privacy_status,
    readReceipts: u.read_receipts,
    theme: u.theme,
    createdAt: u.created_at,
  };
}

export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    about: u.about,
    avatarUrl: u.avatar_url,
    isOnline: u.is_online,
    lastSeen: u.last_seen,
  };
}

export function mapUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    phone: u.phone,
    about: u.about,
    avatarUrl: u.avatar_url,
    isOnline: u.is_online,
    lastSeen: u.last_seen,
  };
}

export function mapMessage(row) {
  if (!row) return null;
  const deleted = row.deleted_for_everyone;
  return {
    id: row.id,
    chatId: row.chat_id,
    senderId: row.sender_id,
    type: row.type,
    content: deleted ? null : row.content,
    encrypted: Boolean(row.encrypted),
    mediaUrl: deleted ? null : row.media_url,
    mediaName: deleted ? null : row.media_name,
    mediaSize: deleted ? null : row.media_size,
    mimeType: deleted ? null : row.mime_type,
    duration: row.duration,
    latitude: deleted ? null : row.latitude,
    longitude: deleted ? null : row.longitude,
    replyTo: row.reply_to,
    forwarded: row.forwarded,
    editedAt: row.edited_at,
    deletedForEveryone: deleted,
    createdAt: row.created_at,
    sender: row.sender_id
      ? {
          id: row.sender_id,
          name: row.sender_name,
          username: row.sender_username,
          avatarUrl: row.sender_avatar,
        }
      : null,
    reply: row.reply_id
      ? {
          id: row.reply_id,
          content: row.reply_content,
          type: row.reply_type,
          encrypted: Boolean(row.reply_encrypted),
          senderName: row.reply_sender_name,
        }
      : null,
    reactions: parseJson(row.reactions) || [],
    readBy: parseJson(row.read_by) || [],
    starredBy: parseJson(row.starred_by) || [],
    poll: row.poll_question
      ? {
          question: row.poll_question,
          options: parseJson(row.poll_options) || [],
          multiple: row.poll_multiple,
          votes: parseJson(row.poll_votes) || [],
        }
      : null,
  };
}

export function mapChat(row) {
  const members = (parseJson(row.members) || []).map((m) => ({
    ...m,
    // JSON_OBJECT returns 1/0 for the TINYINT flag.
    isOnline: Boolean(m.isOnline),
  }));
  const other =
    row.type === 'direct'
      ? members.find((m) => m.id !== row.viewer_id) || null
      : null;
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    description: row.description,
    avatarUrl: row.avatar_url,
    inviteCode: row.invite_code,
    isPublic: row.is_public,
    isSecret: Boolean(row.is_secret),
    parentId: row.parent_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    role: row.role,
    muted: row.muted,
    pinned: row.pinned,
    archived: row.archived,
    lastReadAt: row.last_read_at,
    unreadCount: Number(row.unread_count || 0),
    memberCount: members.length ? Number(row.member_count || members.length) : 0,
    members,
    otherUser: other,
    lastMessage: row.last_message_id
      ? {
          id: row.last_message_id,
          senderId: row.last_message_sender,
          type: row.last_message_type,
          content: row.last_message_deleted ? null : row.last_message_content,
          encrypted: Boolean(row.last_message_encrypted),
          mediaName: row.last_message_name,
          createdAt: row.last_message_created_at,
          deletedForEveryone: row.last_message_deleted,
          senderName: row.last_message_sender_name,
        }
      : null,
  };
}

export function canPost(chatType, role) {
  if (chatType === 'channel' || chatType === 'community') {
    return role === 'owner' || role === 'admin';
  }
  return true;
}
