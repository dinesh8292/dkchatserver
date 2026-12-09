import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { newId, query } from '../db.js';
import {
  asyncHandler,
  fullUser,
  HttpError,
  signToken,
} from '../helpers.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

const USERNAME_RE = /^[a-z0-9._]{3,30}$/;

router.post(
  '/register',
  asyncHandler(async (req, res) => {
    let { username, name, phone, password } = req.body || {};
    username = String(username || '').trim().toLowerCase();
    name = String(name || '').trim();
    phone = String(phone || '').trim() || null;

    if (!USERNAME_RE.test(username)) {
      throw new HttpError(
        400,
        'Username must be 3-30 characters (letters, numbers, dot or underscore)'
      );
    }
    if (name.length < 2) throw new HttpError(400, 'Please enter your name');
    if (!password || String(password).length < 6) {
      throw new HttpError(400, 'Password must be at least 6 characters');
    }

    const existing = await query(
      'SELECT id FROM users WHERE username = $1 OR ($2 IS NOT NULL AND phone = $2)',
      [username, phone]
    );
    if (existing.rowCount) {
      throw new HttpError(409, 'That username or phone number is already taken');
    }

    const hash = await bcrypt.hash(String(password), 10);
    const id = newId();
    await query(
      `INSERT INTO users (id, username, name, phone, password_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, username, name, phone, hash]
    );
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);

    const user = rows[0];
    res.status(201).json({ token: signToken(user), user: fullUser(user) });
  })
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const identifier = String(req.body?.identifier || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!identifier || !password) {
      throw new HttpError(400, 'Enter your username and password');
    }

    const { rows } = await query(
      'SELECT * FROM users WHERE lower(username) = $1 OR phone = $1 LIMIT 1',
      [identifier]
    );
    const user = rows[0];
    if (!user) throw new HttpError(401, 'Invalid username or password');

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) throw new HttpError(401, 'Invalid username or password');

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
