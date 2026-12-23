import Leaderboard from '../models/Leaderboard.js';
import User from '../models/User.js';
import UserPrediction from '../models/UserPrediction.js';

export const POINTS_PER_CORRECT_PREDICTION = 10;

/**
 * Calculates accuracy percentage rounded to 1 decimal place.
 */
export function calculateAccuracy(correctPredictions, totalPredictions) {
  if (!totalPredictions || totalPredictions <= 0) return 0;
  return Math.round((correctPredictions / totalPredictions) * 1000) / 10;
}

/**
 * Ensures a leaderboard entry exists for the given user.
 */
export async function ensureLeaderboardEntry(userId, displayName = '') {
  let entry = await Leaderboard.findOne({ user: userId });
  if (entry) return entry;

  let resolvedName = displayName;
  if (!resolvedName) {
    const userDoc = await User.findById(userId).select('name').lean();
    resolvedName = userDoc?.name || 'Cricket Fan';
  }

  entry = await Leaderboard.findOneAndUpdate(
    { user: userId },
    {
      $setOnInsert: {
        user: userId,
        displayName: resolvedName,
        totalPredictions: 0,
        correctPredictions: 0,
        score: 0,
        accuracy: 0,
      },
    },
    { upsert: true, returnDocument: 'after' }
  );

  return entry;
}

/**
 * Settles all unscored predictions for a match and updates persistent leaderboard scores.
 * Uses an atomic `{ _id, scored: false }` guard so the same prediction can NEVER be scored twice.
 *
 * @param {string|import('mongoose').Types.ObjectId} matchObjectId
 * @param {'teamA'|'teamB'} winnerTeam
 * @returns {Promise<{ settledCount: number, skippedCount: number, correctCount: number, pointsDistributed: number }>}
 */
export async function settleMatchPredictions(matchObjectId, winnerTeam) {
  if (winnerTeam !== 'teamA' && winnerTeam !== 'teamB') {
    throw new Error('winnerTeam must be either "teamA" or "teamB".');
  }

  const predictions = await UserPrediction.find({
    match: matchObjectId,
    scored: false,
  }).lean();

  let settledCount = 0;
  let skippedCount = 0;
  let correctCount = 0;
  let pointsDistributed = 0;

  for (const pred of predictions) {
    const isCorrect = pred.predictedWinner === winnerTeam;
    const pointsAwarded = isCorrect ? POINTS_PER_CORRECT_PREDICTION : 0;
    const status = isCorrect ? 'won' : 'lost';

    // Atomic guard: only transitions `scored` from false -> true once
    const updated = await UserPrediction.findOneAndUpdate(
      { _id: pred._id, scored: false },
      {
        $set: {
          scored: true,
          status,
          pointsAwarded,
          scoredAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      skippedCount += 1;
      continue;
    }

    settledCount += 1;
    if (isCorrect) {
      correctCount += 1;
      pointsDistributed += pointsAwarded;
    }

    // Recompute user's persistent leaderboard entry from scored predictions for exact consistency
    await syncUserLeaderboard(pred.user);
  }

  return {
    settledCount,
    skippedCount,
    correctCount,
    pointsDistributed,
  };
}

/**
 * Recomputes a single user's leaderboard record from all their scored predictions.
 * Keeps totalPredictions, correctPredictions, score, and accuracy strictly accurate.
 */
export async function syncUserLeaderboard(userId) {
  const userDoc = await User.findById(userId).select('name').lean();
  const displayName = userDoc?.name || 'Cricket Fan';

  const scoredPredictions = await UserPrediction.find({
    user: userId,
    scored: true,
  }).lean();

  const totalPredictions = scoredPredictions.length;
  const correctPredictions = scoredPredictions.filter((p) => p.status === 'won').length;
  const score = scoredPredictions.reduce((sum, p) => sum + (p.pointsAwarded || 0), 0);
  const accuracy = calculateAccuracy(correctPredictions, totalPredictions);

  return Leaderboard.findOneAndUpdate(
    { user: userId },
    {
      $set: {
        displayName,
        totalPredictions,
        correctPredictions,
        score,
        accuracy,
      },
    },
    { upsert: true, returnDocument: 'after' }
  );
}

/**
 * Fetches ranked leaderboard entries sorted by score DESC, correctPredictions DESC, accuracy DESC.
 */
export async function getLeaderboard(limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const entries = await Leaderboard.find({})
    .sort({ score: -1, correctPredictions: -1, accuracy: -1, updatedAt: 1 })
    .limit(safeLimit)
    .lean();

  return entries.map((entry, idx) => ({
    rank: idx + 1,
    userId: String(entry.user),
    displayName: entry.displayName,
    score: entry.score,
    totalPredictions: entry.totalPredictions,
    correctPredictions: entry.correctPredictions,
    accuracy: entry.accuracy,
    updatedAt: entry.updatedAt,
  }));
}
