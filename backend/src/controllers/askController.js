import Ball from '../models/Ball.js';
import { ApiError } from '../middleware/errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { resolveMatchByIdOrSlug } from './matchController.js';
import { ChatRateLimiter } from '../services/chatRateLimiter.js';
import { buildMatchContext, answerMatchQuestion } from '../services/askMatchService.js';

// Reuse sliding-window rate limiter to protect LLM quota (max 8 questions / 30s per client)
export const askRateLimiter = new ChatRateLimiter({
  windowMs: 30_000,
  maxMessages: 8,
  minCooldownMs: 800,
});

/**
 * POST /api/matches/:id/ask
 * Answers natural-language questions grounded strictly in live match data.
 */
export const askTheMatch = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const rawQuestion = req.body?.question;
  const history = Array.isArray(req.body?.history) ? req.body.history : [];

  if (typeof rawQuestion !== 'string' || !rawQuestion.trim()) {
    throw new ApiError(400, 'Please enter a non-empty question about the match.');
  }

  const question = rawQuestion.trim();
  if (question.length > 400) {
    throw new ApiError(400, 'Question cannot exceed 400 characters.');
  }

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  // Rate limit by authenticated user ID or client IP
  const requesterKey = req.user?._id ? `user:${req.user._id}` : `ip:${req.ip || 'unknown'}`;
  const rateCheck = askRateLimiter.check(requesterKey);
  if (!rateCheck.allowed) {
    throw new ApiError(429, rateCheck.reason || 'Too many questions. Please wait a moment.');
  }

  const publicId = match.slug || String(match._id);
  const query = {
    ...(match.slug
      ? { $or: [{ matchId: match.slug }, { match: match._id }] }
      : { match: match._id }),
    ...(match.cycleStartSeq ? { seq: { $gt: match.cycleStartSeq } } : {}),
  };

  const allBalls = await Ball.find(query).sort({ seq: 1 }).lean();
  const matchContext = buildMatchContext(match, allBalls);

  const result = await answerMatchQuestion({
    question,
    matchContext,
    history,
  });

  res.status(200).json({
    matchId: publicId,
    question,
    answer: result.answer,
    source: result.source,
    factsSummary: {
      score: `${matchContext.score}/${matchContext.wickets}`,
      overs: matchContext.overs,
      battingTeam: matchContext.battingTeamShort,
      currentRunRate: matchContext.currentRunRate,
      requiredRunRate: matchContext.requiredRunRate,
      target: matchContext.target,
      lastSeq: allBalls.length > 0 ? allBalls[allBalls.length - 1].seq || 0 : 0,
    },
    timestamp: new Date().toISOString(),
  });
});
