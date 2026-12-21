import User from '../models/User.js';
import { ApiError } from '../middleware/errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { generateToken } from '../utils/generateToken.js';

/**
 * @route   POST /api/auth/signup
 * @desc    Register a new user (always assigned the 'fan' role server-side)
 * @access  Public
 */
export const signup = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;
  const normalizedEmail = email.trim().toLowerCase();

  const existingUser = await User.findOne({ email: normalizedEmail });
  if (existingUser) {
    throw new ApiError(409, 'An account with this email already exists');
  }

  // SECURITY: Always enforce 'fan' on public signup so callers cannot self-assign 'admin'
  const user = await User.create({
    name: name.trim(),
    email: normalizedEmail,
    password,
    role: 'fan',
  });

  const token = generateToken(user);

  res.status(201).json({
    token,
    user: user.toJSON(),
  });
});

/**
 * @route   POST /api/auth/login
 * @desc    Authenticate user and return JWT + sanitized user object
 * @access  Public
 */
export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const normalizedEmail = email.trim().toLowerCase();

  // Explicitly select password because the User schema hides it by default
  const user = await User.findOne({ email: normalizedEmail }).select('+password');

  // Use the same generic message for missing user and wrong password
  // to prevent attackers from discovering registered email addresses
  if (!user || !(await user.comparePassword(password))) {
    throw new ApiError(401, 'Invalid email or password');
  }

  const token = generateToken(user);

  res.status(200).json({
    token,
    user: user.toJSON(),
  });
});
