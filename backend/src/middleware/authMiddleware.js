import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import User from '../models/User.js';
import { ApiError } from './errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * Authenticates requests using a Bearer JWT in the Authorization header.
 * Attaches the verified user document (without password hash) to req.user.
 */
export const protect = asyncHandler(async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new ApiError(401, 'Authentication required. Please provide a Bearer token.');
  }

  const token = authHeader.split(' ')[1];
  if (!token) {
    throw new ApiError(401, 'Authentication token is missing.');
  }

  const secret = process.env.JWT_SECRET || env.JWT_SECRET;
  const decoded = jwt.verify(token, secret);

  const user = await User.findById(decoded.sub);
  if (!user) {
    throw new ApiError(401, 'User belonging to this token no longer exists.');
  }

  req.user = user;
  next();
});

/**
 * Role-based authorization middleware factory.
 * Must be placed after `protect` in the middleware chain.
 *
 * Example: router.post('/matches', protect, authorize('admin'), createMatch)
 */
export function authorize(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return next(new ApiError(401, 'Authentication required.'));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new ApiError(
          403,
          `Forbidden: requires role ${allowedRoles.join(' or ')}.`
        )
      );
    }

    next();
  };
}
