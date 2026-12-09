import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { HttpError } from '../helpers.js';

export function requireAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Authentication required'));

  try {
    const payload = jwt.verify(token, config.jwtSecret);
    req.user = { id: payload.sub, username: payload.username };
    next();
  } catch {
    next(new HttpError(401, 'Invalid or expired session'));
  }
}
