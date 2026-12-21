import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

/**
 * Signs a JSON Web Token containing only non-sensitive identity claims.
 *
 * @param {object} user - Mongoose User document
 * @returns {string} Signed JWT string
 */
export function generateToken(user) {
  const secret = process.env.JWT_SECRET || env.JWT_SECRET;
  const expiresIn = process.env.JWT_EXPIRES_IN || env.JWT_EXPIRES_IN || '7d';

  if (!secret) {
    throw new Error('JWT_SECRET is not configured.');
  }

  return jwt.sign(
    {
      sub: user._id.toString(),
      role: user.role,
    },
    secret,
    { expiresIn }
  );
}
