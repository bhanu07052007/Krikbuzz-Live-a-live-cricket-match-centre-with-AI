import { asyncHandler } from '../utils/asyncHandler.js';
import { getLeaderboard, POINTS_PER_CORRECT_PREDICTION } from '../services/leaderboardService.js';

/**
 * GET /api/leaderboard?limit=20
 * Public endpoint returning ranked prediction leaderboard entries from MongoDB.
 */
export const listLeaderboard = asyncHandler(async (req, res) => {
  const rawLimit = req.query.limit;
  const limit = rawLimit !== undefined ? Math.max(1, Math.min(100, Number(rawLimit) || 20)) : 20;

  const leaderboard = await getLeaderboard(limit);

  res.status(200).json({
    pointsPerCorrectPrediction: POINTS_PER_CORRECT_PREDICTION,
    leaderboard,
  });
});
