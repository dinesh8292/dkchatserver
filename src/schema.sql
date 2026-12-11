-- dkchat database schema (MySQL 8, database "dkchat").
-- This script is idempotent: it can be run on every boot with AUTO_SETUP=1.

SET NAMES utf8mb4;
SET time_zone = '+00:00';

CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) PRIMARY KEY DEFAULT (UUID()),
  username VARCHAR(40) NOT NULL UNIQUE,
  phone VARCHAR(30) NULL UNIQUE,
  name VARCHAR(80) NOT NULL,
  about VARCHAR(500) NOT NULL DEFAULT 'Hey there! I am using dkchat.',
  avatar_url TEXT,
  password_hash VARCHAR(255) NOT NULL,
  public_key VARCHAR(120) NULL,
  last_seen DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  is_online TINYINT(1) NOT NULL DEFAULT 0,
  privacy_last_seen VARCHAR(10) DEFAULT 'everyone',
  privacy_profile_photo VARCHAR(10) DEFAULT 'everyone',
  privacy_about VARCHAR(10) DEFAULT 'everyone',
  privacy_status VARCHAR(10) DEFAULT 'contacts',
  read_receipts TINYINT(1) NOT NULL DEFAULT 1,
  theme VARCHAR(10) DEFAULT 'dark',
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS contacts (
  owner_id CHAR(36) NOT NULL,
  contact_id CHAR(36) NOT NULL,
  nickname VARCHAR(80),
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (owner_id, contact_id),
  CONSTRAINT fk_contacts_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_contacts_contact FOREIGN KEY (contact_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blocked_users (
  blocker_id CHAR(36) NOT NULL,
  blocked_id CHAR(36) NOT NULL,
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (blocker_id, blocked_id),
  CONSTRAINT fk_blocked_blocker FOREIGN KEY (blocker_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_blocked_blocked FOREIGN KEY (blocked_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS chats (
  id CHAR(36) PRIMARY KEY DEFAULT (UUID()),
  type VARCHAR(12) NOT NULL,
  name VARCHAR(120),
  description TEXT,
  avatar_url TEXT,
  invite_code VARCHAR(24) UNIQUE,
  is_public TINYINT(1) NOT NULL DEFAULT 0,
  is_secret TINYINT(1) NOT NULL DEFAULT 0,
  parent_id CHAR(36) NULL,
  created_by CHAR(36) NULL,
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  updated_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  CONSTRAINT chk_chats_type CHECK (type IN ('direct', 'group', 'channel', 'community')),
  CONSTRAINT fk_chats_parent FOREIGN KEY (parent_id) REFERENCES chats(id) ON DELETE SET NULL,
  CONSTRAINT fk_chats_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS chat_members (
  chat_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  role VARCHAR(10) NOT NULL DEFAULT 'member',
  muted TINYINT(1) NOT NULL DEFAULT 0,
  pinned TINYINT(1) NOT NULL DEFAULT 0,
  archived TINYINT(1) NOT NULL DEFAULT 0,
  last_read_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  joined_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (chat_id, user_id),
  KEY idx_chat_members_user (user_id),
  CONSTRAINT chk_members_role CHECK (role IN ('owner', 'admin', 'member', 'follower')),
  CONSTRAINT fk_members_chat FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
  CONSTRAINT fk_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS messages (
  id CHAR(36) PRIMARY KEY DEFAULT (UUID()),
  chat_id CHAR(36) NOT NULL,
  sender_id CHAR(36) NULL,
  type VARCHAR(16) NOT NULL DEFAULT 'text',
  content TEXT,
  encrypted TINYINT(1) NOT NULL DEFAULT 0,
  media_url TEXT,
  media_name TEXT,
  media_size BIGINT,
  mime_type VARCHAR(160),
  duration INT,
  latitude DOUBLE,
  longitude DOUBLE,
  reply_to CHAR(36) NULL,
  forwarded TINYINT(1) NOT NULL DEFAULT 0,
  edited_at DATETIME(3),
  deleted_for_everyone TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  KEY idx_messages_chat_created (chat_id, created_at),
  KEY idx_messages_sender (sender_id),
  CONSTRAINT fk_messages_chat FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
  CONSTRAINT fk_messages_sender FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_messages_reply FOREIGN KEY (reply_to) REFERENCES messages(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS message_reads (
  message_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  read_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (message_id, user_id),
  CONSTRAINT fk_reads_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_reads_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS message_reactions (
  message_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  emoji VARCHAR(16) NOT NULL,
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (message_id, user_id),
  CONSTRAINT fk_reactions_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_reactions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS message_deletes (
  message_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  PRIMARY KEY (message_id, user_id),
  CONSTRAINT fk_deletes_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_deletes_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS message_stars (
  message_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  PRIMARY KEY (message_id, user_id),
  CONSTRAINT fk_stars_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_stars_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS polls (
  message_id CHAR(36) PRIMARY KEY,
  question TEXT NOT NULL,
  options JSON NOT NULL,
  multiple TINYINT(1) NOT NULL DEFAULT 0,
  CONSTRAINT fk_polls_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS poll_votes (
  message_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  option_index INT NOT NULL,
  PRIMARY KEY (message_id, user_id, option_index),
  CONSTRAINT fk_votes_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_votes_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS statuses (
  id CHAR(36) PRIMARY KEY DEFAULT (UUID()),
  user_id CHAR(36) NOT NULL,
  type VARCHAR(10) NOT NULL DEFAULT 'text',
  content TEXT,
  media_url TEXT,
  background VARCHAR(40) DEFAULT 'emerald',
  privacy VARCHAR(10) DEFAULT 'contacts',
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  expires_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3) + INTERVAL 24 HOUR),
  KEY idx_statuses_expiry (expires_at),
  CONSTRAINT fk_statuses_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS status_views (
  status_id CHAR(36) NOT NULL,
  viewer_id CHAR(36) NOT NULL,
  viewed_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (status_id, viewer_id),
  CONSTRAINT fk_status_views_status FOREIGN KEY (status_id) REFERENCES statuses(id) ON DELETE CASCADE,
  CONSTRAINT fk_status_views_viewer FOREIGN KEY (viewer_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS status_reactions (
  status_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  emoji VARCHAR(16) NOT NULL,
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (status_id, user_id),
  CONSTRAINT fk_status_reactions_status FOREIGN KEY (status_id) REFERENCES statuses(id) ON DELETE CASCADE,
  CONSTRAINT fk_status_reactions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS calls (
  id CHAR(36) PRIMARY KEY DEFAULT (UUID()),
  chat_id CHAR(36) NULL,
  caller_id CHAR(36) NULL,
  callee_id CHAR(36) NULL,
  type VARCHAR(8) NOT NULL DEFAULT 'voice',
  is_private TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'ringing',
  started_at DATETIME(3),
  ended_at DATETIME(3),
  duration INT DEFAULT 0,
  created_at DATETIME(3) DEFAULT (UTC_TIMESTAMP(3)),
  KEY idx_calls_users (caller_id, callee_id, created_at),
  CONSTRAINT fk_calls_chat FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE SET NULL,
  CONSTRAINT fk_calls_caller FOREIGN KEY (caller_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_calls_callee FOREIGN KEY (callee_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(60) PRIMARY KEY,
  value TEXT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
