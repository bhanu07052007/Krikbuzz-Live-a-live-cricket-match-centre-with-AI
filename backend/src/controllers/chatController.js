import Chat from '../models/Chat.js';
import { ApiError } from '../middleware/errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { resolveMatchByIdOrSlug } from './matchController.js';
import { chatRateLimiter } from '../services/chatRateLimiter.js';
import { moderateMessage } from '../services/chatModeration.js';

/**
 * Formats a persisted Chat document into the JSON contract shared by REST & WebSocket.
 */
export function serializeChatMessage(chatDoc, userDoc = null) {
  const c = chatDoc.toObject ? chatDoc.toObject() : chatDoc;
  const author = userDoc || (c.user && typeof c.user === 'object' ? c.user : null);

  return {
    id: String(c._id),
    matchId: c.matchId || null,
    userId: author?._id ? String(author._id) : String(c.user),
    userName: author?.name || 'Fan',
    message: c.message,
    moderationStatus: c.moderationStatus || 'approved',
    moderationSource: c.moderationSource || 'rules',
    createdAt: c.createdAt,
  };
}

/**
 * Core shared pipeline for rate-limiting, moderating, persisting, and broadcasting a chat message.
 * Reused by both REST POST /api/matches/:id/chat and WebSocket incoming `chat` events.
 */
export async function processIncomingChatMessage({
  match,
  user,
  rawMessage,
  rateLimiter = chatRateLimiter,
  moderationFn = moderateMessage,
}) {
  const text = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (!text) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_MESSAGE',
      error: 'Message cannot be empty.',
    };
  }

  // 1. Per-user rate limiting
  const rateCheck = rateLimiter.check(user._id);
  if (!rateCheck.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'RATE_LIMITED',
      error: rateCheck.reason,
      retryAfterMs: rateCheck.retryAfterMs,
    };
  }

  // 2. Rule-based + optional AI moderation (fails safely)
  const moderation = await moderationFn(text);
  if (!moderation.allowed) {
    return {
      ok: false,
      status: 422,
      code: 'MODERATION_BLOCKED',
      error: moderation.reason || 'Message blocked by moderation.',
      moderationSource: moderation.source,
      category: moderation.category,
    };
  }

  // 3. Persist approved message to MongoDB
  const publicId = match.slug || String(match._id);
  const created = await Chat.create({
    match: match._id,
    user: user._id,
    message: text,
    isDeleted: false,
    moderationStatus: 'approved',
    moderationReason: '',
    moderationSource: moderation.source,
  });

  const serialized = {
    ...serializeChatMessage(created, user),
    matchId: publicId,
  };

  return {
    ok: true,
    message: serialized,
  };
}

/**
 * GET /api/matches/:id/chat?limit=50
 * Returns recent approved chat messages ordered chronologically (oldest -> newest).
 */
export const getMatchChat = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const publicId = match.slug || String(match._id);
  const docs = await Chat.find({
    match: match._id,
    isDeleted: false,
    moderationStatus: { $ne: 'blocked' },
  })
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate('user', 'name')
    .lean();

  const messages = docs
    .reverse()
    .map((doc) => ({ ...serializeChatMessage(doc), matchId: publicId }));

  res.status(200).json({ messages });
});

/**
 * POST /api/matches/:id/chat
 * Auth-required endpoint that rate-limits, moderates, persists, and broadcasts chat messages.
 */
export const postMatchChat = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const result = await processIncomingChatMessage({
    match,
    user: req.user,
    rawMessage: req.body?.text ?? req.body?.message,
  });

  if (!result.ok) {
    throw new ApiError(result.status, result.error);
  }

  // Broadcast to all WebSocket subscribers in this match room (if WS manager is attached)
  const wsManager = req.app.locals.wsManager;
  if (wsManager && typeof wsManager.broadcastChat === 'function') {
    wsManager.broadcastChat(result.message.matchId, result.message);
  }

  res.status(201).json({ message: result.message });
});
