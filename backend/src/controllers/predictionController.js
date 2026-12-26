import Ball from '../models/Ball.js';
import Prediction from '../models/Prediction.js';
import UserPrediction from '../models/UserPrediction.js';
import OverPrediction, { ALLOWED_OVER_BUCKETS } from '../models/OverPrediction.js';
import { ApiError } from '../middleware/errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { resolveMatchByIdOrSlug } from './matchController.js';
import { calculateWinProbability } from '../services/winProbability.js';
import { ensureLeaderboardEntry, settleMatchPredictions } from '../services/leaderboardService.js';
import {
  hasOverStarted,
  settleCompletedOvers,
  getMatchLeaderboard as computeMatchLeaderboard,
} from '../services/overPredictionService.js';

/**
 * Helper to fetch all balls for a match and compute current win probability.
 */
export async function computeLiveMatchPrediction(match) {
  const publicId = match.slug || String(match._id);
  const query = {
    ...(match.slug
      ? { $or: [{ matchId: match.slug }, { match: match._id }] }
      : { match: match._id }),
    ...(match.cycleStartSeq ? { seq: { $gt: match.cycleStartSeq } } : {}),
  };

  const balls = await Ball.find(query).sort({ seq: 1 }).lean();
  return calculateWinProbability(match, balls);
}

/**
 * GET /api/matches/:id/prediction
 * Returns live transparent win probability, explanation factors, and recent snapshots.
 */
export const getMatchPrediction = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const prediction = await computeLiveMatchPrediction(match);

  // Fetch recent persisted prediction snapshots for context
  const history = await Prediction.find({ match: match._id })
    .sort({ createdAt: -1 })
    .limit(12)
    .select('innings over teamAWinProb teamBWinProb projectedScore summary createdAt')
    .lean();

  res.status(200).json({
    matchId: match.slug || String(match._id),
    prediction,
    history: history.reverse(),
  });
});

/**
 * POST /api/matches/:id/predictions/user
 * Allows an authenticated user to submit one winner prediction for the match.
 */
export const submitUserPrediction = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { predictedWinner } = req.body;

  if (predictedWinner !== 'teamA' && predictedWinner !== 'teamB') {
    throw new ApiError(400, 'predictedWinner must be either "teamA" or "teamB".');
  }

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  if (match.status === 'completed' || match.status === 'abandoned') {
    throw new ApiError(400, 'Predictions are closed for this match.');
  }

  const existing = await UserPrediction.findOne({
    match: match._id,
    user: req.user._id,
  }).lean();

  if (existing) {
    throw new ApiError(409, 'You have already submitted a prediction for this match.');
  }

  const livePrediction = await computeLiveMatchPrediction(match);
  const predictedTeamName =
    predictedWinner === 'teamA' ? match.teamA.name : match.teamB.name;
  const confidenceAtPrediction =
    predictedWinner === 'teamA'
      ? livePrediction.teamAWinProb
      : livePrediction.teamBWinProb;

  const publicId = match.slug || String(match._id);

  let created;
  try {
    created = await UserPrediction.create({
      match: match._id,
      matchId: publicId,
      user: req.user._id,
      predictedWinner,
      predictedTeamName,
      confidenceAtPrediction,
    });
  } catch (err) {
    if (err.code === 11000) {
      throw new ApiError(409, 'You have already submitted a prediction for this match.');
    }
    throw err;
  }

  // Ensure user appears on leaderboard right away (with 0 scored until settled)
  await ensureLeaderboardEntry(req.user._id, req.user.name);

  res.status(201).json({
    prediction: {
      id: String(created._id),
      matchId: created.matchId,
      predictedWinner: created.predictedWinner,
      predictedTeamName: created.predictedTeamName,
      confidenceAtPrediction: created.confidenceAtPrediction,
      status: created.status,
      pointsAwarded: created.pointsAwarded,
      scored: created.scored,
      createdAt: created.createdAt,
    },
  });
});

/**
 * GET /api/matches/:id/predictions/me
 * Returns the logged-in user's prediction for a match, or null.
 */
export const getMyPrediction = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const pred = await UserPrediction.findOne({
    match: match._id,
    user: req.user._id,
  }).lean();

  res.status(200).json({
    prediction: pred
      ? {
          id: String(pred._id),
          matchId: pred.matchId,
          predictedWinner: pred.predictedWinner,
          predictedTeamName: pred.predictedTeamName,
          confidenceAtPrediction: pred.confidenceAtPrediction,
          status: pred.status,
          pointsAwarded: pred.pointsAwarded,
          scored: pred.scored,
          createdAt: pred.createdAt,
        }
      : null,
  });
});

/**
 * POST /api/matches/:id/predictions/settle
 * Admin-only endpoint to settle all unscored predictions for a match.
 * Safe to call repeatedly: duplicate scoring is atomically prevented.
 */
export const settlePredictions = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { winnerTeam } = req.body;

  if (winnerTeam !== 'teamA' && winnerTeam !== 'teamB') {
    throw new ApiError(400, 'winnerTeam must be either "teamA" or "teamB".');
  }

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const result = await settleMatchPredictions(match._id, winnerTeam);

  res.status(200).json({
    matchId: match.slug || String(match._id),
    winnerTeam,
    ...result,
  });
});

/**
 * POST /api/matches/:id/predictions
 * Original specification endpoint: per-over run-bucket prediction (0-5, 6-10, 11+).
 * Locked once the target over starts. Strictly one prediction per fan per over.
 */
export const submitOverPrediction = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { innings, over, bucket } = req.body;

  const parsedInnings = Number(innings);
  const parsedOver = Number(over);

  if (!Number.isInteger(parsedInnings) || parsedInnings < 1 || parsedInnings > 4) {
    throw new ApiError(400, 'innings must be an integer between 1 and 4.');
  }
  if (!Number.isInteger(parsedOver) || parsedOver < 0) {
    throw new ApiError(400, 'over must be a non-negative integer.');
  }
  if (!ALLOWED_OVER_BUCKETS.includes(bucket)) {
    throw new ApiError(400, `bucket must be one of: ${ALLOWED_OVER_BUCKETS.join(', ')}.`);
  }

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  if (match.status === 'completed' || match.status === 'abandoned') {
    throw new ApiError(400, 'Predictions are closed for this match.');
  }

  const publicId = match.slug || String(match._id);
  const query = {
    $or: [{ matchId: publicId }, { match: match._id }],
    ...(match.cycleStartSeq ? { seq: { $gt: match.cycleStartSeq } } : {}),
  };
  const balls = await Ball.find(query).sort({ seq: 1 }).lean();

  if (hasOverStarted(balls, parsedInnings, parsedOver)) {
    throw new ApiError(409, `Predictions are locked because innings ${parsedInnings} over ${parsedOver} has already started.`);
  }

  const existing = await OverPrediction.findOne({
    match: match._id,
    user: req.user._id,
    innings: parsedInnings,
    over: parsedOver,
  }).lean();

  if (existing) {
    throw new ApiError(409, `You have already submitted a prediction for innings ${parsedInnings} over ${parsedOver}.`);
  }

  let created;
  try {
    created = await OverPrediction.create({
      match: match._id,
      matchId: publicId,
      user: req.user._id,
      innings: parsedInnings,
      over: parsedOver,
      bucket,
    });
  } catch (err) {
    if (err.code === 11000) {
      throw new ApiError(409, `You have already submitted a prediction for innings ${parsedInnings} over ${parsedOver}.`);
    }
    throw err;
  }

  await ensureLeaderboardEntry(req.user._id, req.user.name);

  res.status(201).json({
    prediction: {
      id: String(created._id),
      matchId: created.matchId,
      innings: created.innings,
      over: created.over,
      bucket: created.bucket,
      status: created.status,
      pointsAwarded: created.pointsAwarded,
      scored: created.scored,
      createdAt: created.createdAt,
    },
  });
});

/**
 * GET /api/matches/:id/leaderboard
 * Public match-scoped leaderboard combining settled over-bucket and winner predictions.
 */
export const getMatchLeaderboardHandler = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const rawLimit = req.query.limit;
  const limit = rawLimit !== undefined ? Math.max(1, Math.min(100, Number(rawLimit) || 20)) : 20;

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const publicId = match.slug || String(match._id);
  const query = {
    $or: [{ matchId: publicId }, { match: match._id }],
    ...(match.cycleStartSeq ? { seq: { $gt: match.cycleStartSeq } } : {}),
  };
  const balls = await Ball.find(query).sort({ seq: 1 }).lean();
  await settleCompletedOvers(match._id, balls);

  const leaderboard = await computeMatchLeaderboard(match._id, limit);

  res.status(200).json({
    matchId: publicId,
    leaderboard,
  });
});
