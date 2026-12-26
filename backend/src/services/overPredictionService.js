import OverPrediction, { ALLOWED_OVER_BUCKETS } from '../models/OverPrediction.js';
import UserPrediction from '../models/UserPrediction.js';
import User from '../models/User.js';

export const OVER_POINTS_EXACT = 10;
export const OVER_POINTS_ADJACENT = 3;
export const OVER_POINTS_MISS = 0;

/**
 * Converts total runs scored in an over into its prediction bucket.
 */
export function runsToBucket(runs) {
  const safeRuns = Number(runs) || 0;
  if (safeRuns <= 5) return '0-5';
  if (safeRuns <= 10) return '6-10';
  return '11+';
}

/**
 * Scores a predicted bucket against the actual bucket:
 *  - Exact match: 10 pts
 *  - Adjacent bucket (0-5 <-> 6-10, 6-10 <-> 11+): 3 pts
 *  - Non-adjacent (0-5 <-> 11+): 0 pts
 */
export function calculateBucketPoints(predictedBucket, actualBucket) {
  const predIdx = ALLOWED_OVER_BUCKETS.indexOf(predictedBucket);
  const actualIdx = ALLOWED_OVER_BUCKETS.indexOf(actualBucket);
  if (predIdx < 0 || actualIdx < 0) return OVER_POINTS_MISS;
  const distance = Math.abs(predIdx - actualIdx);
  if (distance === 0) return OVER_POINTS_EXACT;
  if (distance === 1) return OVER_POINTS_ADJACENT;
  return OVER_POINTS_MISS;
}

/**
 * Returns true if the target (innings, over) has already started or passed.
 * Predictions are locked as soon as the first delivery of that over is bowled.
 */
export function hasOverStarted(balls = [], innings, over) {
  for (const b of balls) {
    const bInnings = Number(b.innings);
    const bOver = Number(b.over);
    if (bInnings > innings) return true;
    if (bInnings === innings && bOver >= over) return true;
  }
  return false;
}

/**
 * Returns true when an over has completed (6 legal deliveries bowled,
 * or play has moved to a subsequent over/innings).
 */
export function isOverCompleted(balls = [], innings, over) {
  let legalCount = 0;
  for (const b of balls) {
    const bInnings = Number(b.innings);
    const bOver = Number(b.over);
    if (bInnings > innings) return true;
    if (bInnings === innings && bOver > over) return true;
    if (bInnings === innings && bOver === over) {
      const extraType = b.extraType ?? b.extras?.type ?? 'none';
      const isLegal =
        typeof b.isLegal === 'boolean'
          ? b.isLegal
          : extraType !== 'wide' && extraType !== 'no-ball';
      if (isLegal) legalCount += 1;
    }
  }
  return legalCount >= 6;
}

/**
 * Computes total runs scored in a specific (innings, over).
 */
export function computeOverRuns(balls = [], innings, over) {
  let runs = 0;
  for (const b of balls) {
    if (Number(b.innings) === innings && Number(b.over) === over) {
      const batterRuns = Number(b.batterRuns ?? b.runs ?? 0);
      const extraRuns = Number(b.extraRuns ?? b.extras?.runs ?? 0);
      const ballTotal =
        typeof b.totalRuns === 'number' ? b.totalRuns : batterRuns + extraRuns;
      runs += ballTotal;
    }
  }
  return runs;
}

/**
 * Settles all unscored OverPrediction records for a match whose overs have completed.
 * Uses an atomic `{ _id, scored: false }` guard so repeated settlement NEVER awards duplicate points.
 */
export async function settleCompletedOvers(matchObjectId, balls = []) {
  const pending = await OverPrediction.find({
    match: matchObjectId,
    scored: false,
  }).lean();

  let settledCount = 0;
  let skippedCount = 0;
  let pointsDistributed = 0;

  for (const pred of pending) {
    if (!isOverCompleted(balls, pred.innings, pred.over)) {
      continue;
    }

    const actualRuns = computeOverRuns(balls, pred.innings, pred.over);
    const actualBucket = runsToBucket(actualRuns);
    const pointsAwarded = calculateBucketPoints(pred.bucket, actualBucket);

    const updated = await OverPrediction.findOneAndUpdate(
      { _id: pred._id, scored: false },
      {
        $set: {
          actualRuns,
          actualBucket,
          pointsAwarded,
          status: 'scored',
          scored: true,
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
    pointsDistributed += pointsAwarded;
  }

  return { settledCount, skippedCount, pointsDistributed };
}

/**
 * Builds the match-scoped leaderboard combining scored over-bucket predictions
 * and scored match-winner predictions for a specific match.
 */
export async function getMatchLeaderboard(matchObjectId, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));

  const [overPreds, winnerPreds] = await Promise.all([
    OverPrediction.find({ match: matchObjectId, scored: true }).lean(),
    UserPrediction.find({ match: matchObjectId, scored: true }).lean(),
  ]);

  const byUser = new Map();

  const touch = (userId) => {
    const key = String(userId);
    if (!byUser.has(key)) {
      byUser.set(key, {
        userId: key,
        score: 0,
        totalPredictions: 0,
        correctPredictions: 0,
        overPredictions: 0,
      });
    }
    return byUser.get(key);
  };

  for (const p of overPreds) {
    const row = touch(p.user);
    row.score += Number(p.pointsAwarded || 0);
    row.totalPredictions += 1;
    row.overPredictions += 1;
    if (p.pointsAwarded === OVER_POINTS_EXACT) {
      row.correctPredictions += 1;
    }
  }

  for (const p of winnerPreds) {
    const row = touch(p.user);
    row.score += Number(p.pointsAwarded || 0);
    row.totalPredictions += 1;
    if (p.status === 'won') {
      row.correctPredictions += 1;
    }
  }

  const userIds = [...byUser.keys()];
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } }).select('name').lean()
    : [];
  const nameMap = new Map(users.map((u) => [String(u._id), u.name]));

  const ranked = [...byUser.values()]
    .map((row) => ({
      ...row,
      displayName: nameMap.get(row.userId) || 'Cricket Fan',
      accuracy:
        row.totalPredictions > 0
          ? Math.round((row.correctPredictions / row.totalPredictions) * 1000) / 10
          : 0,
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.correctPredictions - a.correctPredictions ||
        b.accuracy - a.accuracy ||
        a.displayName.localeCompare(b.displayName)
    )
    .slice(0, safeLimit)
    .map((row, idx) => ({
      rank: idx + 1,
      ...row,
    }));

  return ranked;
}
