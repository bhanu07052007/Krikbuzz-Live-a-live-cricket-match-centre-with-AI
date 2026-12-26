import mongoose from 'mongoose';
import Match from '../models/Match.js';
import Ball from '../models/Ball.js';
import { ApiError } from '../middleware/errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { calculateScore } from '../services/scoreCalculator.js';
import { serializeBall, BallSimulator, ballSimulator } from '../services/ballSimulator.js';

/**
 * Resolves a public match identifier (`id` param) to a Match document.
 * Supports both friendly slugs (e.g. "demo") and MongoDB ObjectIds.
 */
export async function resolveMatchByIdOrSlug(idParam) {
  if (!idParam || typeof idParam !== 'string') {
    throw new ApiError(400, 'Match ID is required.');
  }

  const trimmed = idParam.trim().toLowerCase();
  if (!trimmed || !/^[a-z0-9_-]{1,60}$/.test(trimmed)) {
    throw new ApiError(400, `Invalid match ID: "${idParam}".`);
  }

  let match = await Match.findOne({ slug: trimmed }).lean();

  if (!match && mongoose.Types.ObjectId.isValid(idParam)) {
    match = await Match.findById(idParam).lean();
  }

  return match;
}

/**
 * GET /api/matches
 * Returns available matches including the live demo match with computed scoreboard stats.
 */
export const listMatches = asyncHandler(async (req, res) => {
  const matches = await Match.find({})
    .sort({ status: 1, startTime: -1 })
    .lean();

  const enriched = await Promise.all(
    matches.map(async (match) => {
      const publicId = match.slug || String(match._id);
      const query = {
        ...(match.slug
          ? { $or: [{ matchId: match.slug }, { match: match._id }] }
          : { match: match._id }),
        ...(match.cycleStartSeq ? { seq: { $gt: match.cycleStartSeq } } : {}),
      };

      const balls = await Ball.find(query)
        .sort({ seq: 1, createdAt: 1 })
        .lean();

      const score = calculateScore(balls, match.currentInnings || 1);

      return {
        id: publicId,
        _id: String(match._id),
        slug: match.slug || null,
        title: match.title,
        format: match.format,
        status: match.status,
        venue: match.venue,
        startTime: match.startTime,
        toss: match.toss,
        currentInnings: match.currentInnings,
        teamA: match.teamA,
        teamB: match.teamB,
        score: {
          totalRuns: score.totalRuns,
          wickets: score.wickets,
          legalBalls: score.legalBalls,
          overs: score.overs,
          runRate: score.runRate,
          batterRuns: score.batterRuns,
          extraRuns: score.extraRuns,
          totalDeliveries: score.totalDeliveries,
          lastSeq: score.lastSeq,
        },
        resultSummary: match.resultSummary || '',
        createdAt: match.createdAt,
        updatedAt: match.updatedAt,
      };
    })
  );

  res.status(200).json({ matches: enriched });
});

/**
 * GET /api/matches/:id/balls?since=<seq>
 * Returns deliveries with seq strictly greater than `since`, ordered ascending by seq.
 * Exact required response contract: { "balls": [...] }
 */
export const getMatchBalls = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const rawSince = req.query.since;

  let since = 0;
  if (rawSince !== undefined && rawSince !== '') {
    if (!/^\d+$/.test(String(rawSince))) {
      throw new ApiError(
        400,
        `Invalid "since" parameter: "${rawSince}". Must be a non-negative integer.`
      );
    }
    since = Number(rawSince);
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new ApiError(400, 'Invalid "since" parameter: out of safe integer range.');
    }
  }

  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const publicId = match.slug || String(match._id);
  const query = {
    $or: [{ matchId: publicId }, { match: match._id }],
    seq: { $gt: since },
  };

  const balls = await Ball.find(query).sort({ seq: 1 }).lean();

  res.status(200).json({
    balls: balls.map(serializeBall),
  });
});

/**
 * POST /api/matches/:id/simulate
 * Admin-only endpoint to trigger a single simulated delivery immediately.
 */
export const simulateBall = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const match = await resolveMatchByIdOrSlug(id);
  if (!match) {
    throw new ApiError(404, `Match not found: "${id}".`);
  }

  const publicId = match.slug || String(match._id);
  const outcomeKey = req.body?.outcome || null;

  let ball;
  if (publicId === ballSimulator.matchId) {
    ballSimulator.matchDoc = await Match.findById(match._id);
    ball = await ballSimulator.generateAndPersistBall(outcomeKey);
  } else {
    const tempSim = new BallSimulator({ matchId: publicId });
    tempSim.matchDoc = await Match.findById(match._id);
    ball = await tempSim.generateAndPersistBall(outcomeKey);
    const wsManager = req.app.locals.wsManager;
    if (ball && wsManager && typeof wsManager.broadcastBall === 'function') {
      wsManager.broadcastBall(ball);
    }
  }

  if (!ball) {
    throw new ApiError(409, 'Match is already completed or a delivery is currently being generated.');
  }

  res.status(201).json({
    seq: ball.seq,
    ball,
  });
});
