import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { newId, query } from '../db.js';
import {
  asyncHandler,
  fullUser,
  HttpError,
  normalizePhone,
  signToken,
} from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

const USERNAME_RE = /^[a-z0-9._]{3,30}$/;

function looksLikePhone(value) {
  const text = String(value || '').trim();
  return (
    text.length > 0 &&
    /^\+?[\d\s\-().]+$/.test(text) &&
    normalizePhone(text).length >= 7
  );
}

function usernameFromPhone(phone, name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 16);
  return `${base || 'user'}.${String(phone).slice(-6)}`.slice(0, 30);
}

router.post(
  '/register',
  asyncHandler(async (req, res) => {
    let { username, name, phone, password } = req.body || {};
    name = String(name || '').trim();
    username = String(username || '').trim().toLowerCase();
    const phoneDigits = normalizePhone(phone);
    const hasPhone = phoneDigits.length > 0;

    if (name.length < 2) throw new HttpError(400, 'Please enter your name');
    if (hasPhone && !/^\d{7,15}$/.test(phoneDigits)) {
      throw new HttpError(400, 'Enter a valid mobile number (7-15 digits)');
    }
    if (!hasPhone && !username) {
      throw new HttpError(400, 'Enter your mobile number');
    }
    if (username && !USERNAME_RE.test(username)) {
      throw new HttpError(
        400,
        'Username must be 3-30 characters (letters, numbers, dot or underscore)'
      );
    }
    if (!password || String(password).length < 6) {
      throw new HttpError(400, 'Password must be at least 6 characters');
    }

    if (hasPhone) {
      const taken = await query(
        'SELECT id FROM users WHERE phone = $1 OR RIGHT(phone, 10) = RIGHT($1, 10) LIMIT 1',
        [phoneDigits]
      );
      if (taken.rowCount) {
        throw new HttpError(409, 'That mobile number is already registered');
      }
    }

    if (!username) {
      const base = usernameFromPhone(phoneDigits, name);
      username = base;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const taken = await query(
          'SELECT id FROM users WHERE username = $1 LIMIT 1',
          [username]
        );
        if (!taken.rowCount) break;
        username = `${base.slice(0, 25)}.${Math.floor(Math.random() * 900) + 100}`;
      }
    } else {
      const taken = await query(
        'SELECT id FROM users WHERE username = $1 LIMIT 1',
        [username]
      );
      if (taken.rowCount) {
        throw new HttpError(409, 'That username is already taken');
      }
    }

    const hash = await bcrypt.hash(String(password), 10);
    const id = newId();
    await query(
      `INSERT INTO users (id, username, name, phone, password_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, username, name, hasPhone ? phoneDigits : null, hash]
    );
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);

    const user = rows[0];
    res.status(201).json({ token: signToken(user), user: fullUser(user) });
  })
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const raw = String(
      req.body?.identifier ?? req.body?.phone ?? ''
    ).trim();
    const password = String(req.body?.password || '');
    if (!raw || !password) {
      throw new HttpError(400, 'Enter your mobile number and password');
    }

    const identifier = looksLikePhone(raw)
      ? normalizePhone(raw)
      : raw.toLowerCase();

    const { rows } = await query(
      `SELECT * FROM users
       WHERE phone = $1
          OR lower(username) = $1
          OR RIGHT(phone, 10) = RIGHT($1, 10)
       LIMIT 1`,
      [identifier]
    );
    const user = rows[0];
    if (!user) throw new HttpError(401, 'Invalid mobile number or password');

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) throw new HttpError(401, 'Invalid mobile number or password');

    res.json({ token: signToken(user), user: fullUser(user) });
  })
);

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.user.id,
    ]);
    if (!rows[0]) throw new HttpError(404, 'Account not found');
    res.json({ user: fullUser(rows[0]) });
  })
);

router.put(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, about, avatarUrl } = req.body || {};
    await query(
      `UPDATE users SET
         name = COALESCE($2, name),
         about = COALESCE($3, about),
         avatar_url = COALESCE($4, avatar_url)
       WHERE id = $1`,
      [
        req.user.id,
        name !== undefined ? String(name).trim().slice(0, 80) : null,
        about !== undefined ? String(about).slice(0, 200) : null,
        avatarUrl !== undefined ? avatarUrl : null,
      ]
    );
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.user.id,
    ]);
    res.json({ user: fullUser(rows[0]) });
  })
);

router.put(
  '/me/privacy',
  requireAuth,
  asyncHandler(async (req, res) => {
    const allowed = ['everyone', 'contacts', 'nobody'];
    const {
      privacyLastSeen,
      privacyProfilePhoto,
      privacyAbout,
      privacyStatus,
      readReceipts,
    } = req.body || {};
    const pick = (v, fallback) => (allowed.includes(v) ? v : fallback);

    const current = (
      await query('SELECT * FROM users WHERE id = $1', [req.user.id])
    ).rows[0];
    if (!current) throw new HttpError(404, 'Account not found');

    await query(
      `UPDATE users SET
        privacy_last_seen = $2,
        privacy_profile_photo = $3,
        privacy_about = $4,
        privacy_status = $5,
        read_receipts = $6
       WHERE id = $1`,
      [
        req.user.id,
        pick(privacyLastSeen, current.privacy_last_seen),
        pick(privacyProfilePhoto, current.privacy_profile_photo),
        pick(privacyAbout, current.privacy_about),
        pick(privacyStatus, current.privacy_status),
        typeof readReceipts === 'boolean'
          ? readReceipts
          : current.read_receipts,
      ]
    );
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.user.id,
    ]);
    res.json({ user: fullUser(rows[0]) });
  })
);

router.put(
  '/me/theme',
  requireAuth,
  asyncHandler(async (req, res) => {
    const theme = req.body?.theme === 'light' ? 'light' : 'dark';
    await query('UPDATE users SET theme = $2 WHERE id = $1', [
      req.user.id,
      theme,
    ]);
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [
      req.user.id,
    ]);
    res.json({ user: fullUser(rows[0]) });
  })
);

router.put(
  '/me/password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword || String(newPassword).length < 6) {
      throw new HttpError(400, 'New password must be at least 6 characters');
    }
    const user = (
      await query('SELECT * FROM users WHERE id = $1', [req.user.id])
    ).rows[0];
    if (!user) throw new HttpError(404, 'Account not found');
    const ok = await bcrypt.compare(
      String(currentPassword || ''),
      user.password_hash
    );
    if (!ok) throw new HttpError(400, 'Current password is incorrect');
    const hash = await bcrypt.hash(String(newPassword), 10);
    await query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      req.user.id,
      hash,
    ]);
    res.json({ ok: true });
  })
);

export default router;
