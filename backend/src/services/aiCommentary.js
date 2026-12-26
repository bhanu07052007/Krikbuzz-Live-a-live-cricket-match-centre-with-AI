import Ball from '../models/Ball.js';
import { env } from '../config/env.js';
import { calculateScore, formatOvers } from './scoreCalculator.js';
import { FORMAT_BENCHMARKS } from './winProbability.js';
import { callChatCompletion } from './llmClient.js';

/**
 * Determines whether a delivery is a high-impact event worthy of an LLM API call
 * when LLM_COMMENTARY_EVENTS_ONLY is enabled (wickets, 4s, 6s, end-of-over).
 *
 * @param {object} ctx - Structured context from buildCommentaryContext()
 * @returns {boolean}
 */
export function isKeyCommentaryEvent(ctx) {
  if (!ctx) return false;
  if (ctx.isWicket) return true;
  if (Number(ctx.batterRuns) >= 4) return true;
  const isEndOfOver =
    Number(ctx.ballInOver) === 6 &&
    ctx.extraType !== 'wide' &&
    ctx.extraType !== 'no-ball';
  return isEndOfOver;
}

// Track in-flight generation keys (`matchId:seq`) to prevent duplicate AI calls
const inFlightKeys = new Set();

/**
 * Formats a compact one-line summary of a single delivery for AI context.
 */
function describeBallCompact(b) {
  const overLabel = `${b.over}.${b.ballInOver ?? 0}`;
  if (b.isWicket) return `${overLabel}: WICKET (${b.wicketType || 'out'})`;
  const extraType = b.extraType || b.extras?.type || 'none';
  if (extraType === 'wide') return `${overLabel}: ${b.totalRuns ?? 1}wd`;
  if (extraType === 'no-ball') return `${overLabel}: ${b.totalRuns ?? 1}nb`;
  if (extraType === 'bye') return `${overLabel}: ${b.extraRuns ?? b.totalRuns ?? 1}b`;
  if (extraType === 'leg-bye') return `${overLabel}: ${b.extraRuns ?? b.totalRuns ?? 1}lb`;
  const runs = b.totalRuns ?? b.batterRuns ?? b.runs ?? 0;
  return `${overLabel}: ${runs}${runs === 1 ? ' run' : ' runs'}`;
}

/**
 * Builds rich, factual match context for a given ball delivery.
 *
 * @param {object} match - Match document
 * @param {object} ball - Current delivery (serialized or lean doc)
 * @param {Array<object>} allBalls - All persisted match balls up to and including `ball`
 * @returns {object} Structured cricket commentary context
 */
export function buildCommentaryContext(match, ball, allBalls = []) {
  const format = FORMAT_BENCHMARKS[match?.format] ? match.format : 'T20';
  const benchmark = FORMAT_BENCHMARKS[format];

  const innings = Number(ball?.innings || match?.currentInnings || 1);
  const isTeamABatting = innings % 2 === 1;
  const battingTeam = isTeamABatting
    ? match?.teamA?.name || 'Batting Team'
    : match?.teamB?.name || 'Batting Team';
  const battingShort = isTeamABatting
    ? match?.teamA?.shortName || 'BAT'
    : match?.teamB?.shortName || 'BAT';
  const bowlingTeam = isTeamABatting
    ? match?.teamB?.name || 'Bowling Team'
    : match?.teamA?.name || 'Bowling Team';

  const currentBalls = allBalls.filter(
    (b) => b.innings === innings && (typeof b.seq !== 'number' || typeof ball.seq !== 'number' || b.seq <= ball.seq)
  );
  const score = calculateScore(currentBalls, innings);

  const isChase = innings % 2 === 0;
  const prevInningsScore = isChase ? calculateScore(allBalls, innings - 1) : null;
  const target = isChase && prevInningsScore && prevInningsScore.totalDeliveries > 0
    ? prevInningsScore.totalRuns + 1
    : null;
  const runsNeeded = target !== null ? Math.max(0, target - score.totalRuns) : null;
  const ballsRemaining = Math.max(0, benchmark.totalBalls - score.legalBalls);
  const requiredRunRate =
    target !== null && ballsRemaining > 0
      ? Number(((runsNeeded * 6) / ballsRemaining).toFixed(2))
      : target !== null && runsNeeded > 0
        ? 99.99
        : null;

  const previousDeliveries = allBalls
    .filter((b) => b.innings === innings && (typeof ball.seq !== 'number' || (typeof b.seq === 'number' && b.seq < ball.seq)))
    .slice(-5)
    .map(describeBallCompact);

  let situation = 'Building the innings';
  if (ball?.isWicket) {
    situation = 'Crucial wicket fallen — momentum shifts toward the bowling side';
  } else if (target !== null) {
    if (runsNeeded <= 0) {
      situation = `${battingTeam} have reached the target!`;
    } else if (requiredRunRate >= 10) {
      situation = `Steep chase — ${battingTeam} need ${runsNeeded} off ${ballsRemaining} balls (RRR ${requiredRunRate})`;
    } else {
      situation = `Chasing ${target} — ${battingTeam} need ${runsNeeded} off ${ballsRemaining} balls (RRR ${requiredRunRate})`;
    }
  } else if (score.wickets >= 6) {
    situation = 'Batting side under pressure after losing key wickets';
  } else if (score.runRate >= benchmark.parRunRate + 1.5) {
    situation = 'Scoring briskly well above par rate';
  } else if (score.legalBalls >= benchmark.totalBalls - 24) {
    situation = 'Death overs — looking to accelerate';
  } else if (score.legalBalls <= 36) {
    situation = 'Powerplay overs — setting the platform';
  }

  return {
    format,
    innings,
    battingTeam,
    battingShort,
    bowlingTeam,
    striker: ball?.striker || 'Batter',
    bowler: ball?.bowler || 'Bowler',
    over: ball?.over ?? 0,
    ballInOver: ball?.ballInOver ?? 0,
    overLabel: `${ball?.over ?? 0}.${ball?.ballInOver ?? 0}`,
    runsScored: ball?.totalRuns ?? ball?.batterRuns ?? ball?.runs ?? 0,
    batterRuns: ball?.batterRuns ?? ball?.runs ?? 0,
    extraType: ball?.extraType ?? ball?.extras?.type ?? 'none',
    extraRuns: ball?.extraRuns ?? ball?.extras?.runs ?? 0,
    isWicket: Boolean(ball?.isWicket),
    wicketType: ball?.wicketType || 'none',
    score: `${ball?.totalScoreAfterBall ?? score.totalRuns}/${ball?.wicketsAfterBall ?? score.wickets}`,
    overs: formatOvers(score.legalBalls),
    runRate: score.runRate,
    target,
    runsNeeded,
    ballsRemaining,
    requiredRunRate,
    previousDeliveries,
    situation,
    baseCommentary: ball?.commentary || '',
  };
}

/**
 * Generates concise, contextual fallback commentary directly from actual match state
 * when the LLM API key is unavailable or the external provider fails/times out.
 */
export function buildFallbackCommentary(ctx) {
  const chaseSuffix =
    ctx.target !== null && ctx.runsNeeded > 0 && ctx.requiredRunRate !== null
      ? ` ${ctx.battingShort} need ${ctx.runsNeeded} off ${ctx.ballsRemaining} balls (RRR ${ctx.requiredRunRate}).`
      : '';

  if (ctx.isWicket) {
    return (
      `Massive breakthrough for ${ctx.bowlingTeam}! ${ctx.bowler} dismisses ${ctx.striker} (${ctx.wicketType}) ` +
      `with ${ctx.battingShort} at ${ctx.score} (${ctx.overs} ov).${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.extraType === 'wide') {
    return (
      `Wide from ${ctx.bowler} — free run keeps ${ctx.battingShort} ticking at ${ctx.score} after ${ctx.overs} ov.` +
      `${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.extraType === 'no-ball') {
    return (
      `No-ball by ${ctx.bowler}! ${ctx.striker} gets a bonus${ctx.batterRuns > 0 ? ` and picks up ${ctx.batterRuns} off the bat` : ''}, ` +
      `pushing ${ctx.battingShort} to ${ctx.score} (${ctx.overs} ov).${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.extraType === 'bye' || ctx.extraType === 'leg-bye') {
    const label = ctx.extraType === 'bye' ? 'bye' : 'leg-bye';
    return (
      `Smart running for ${ctx.extraRuns} ${label}${ctx.extraRuns > 1 ? 's' : ''} off ${ctx.bowler}. ` +
      `${ctx.battingShort} move to ${ctx.score} (${ctx.overs} ov, CRR ${ctx.runRate}).${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.batterRuns === 6) {
    return (
      `That's huge! ${ctx.striker} clears the rope off ${ctx.bowler} to lift ${ctx.battingShort} to ${ctx.score} ` +
      `(${ctx.overs} ov, CRR ${ctx.runRate}).${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.batterRuns === 4) {
    return (
      `Excellent timing! ${ctx.striker} finds the gap off ${ctx.bowler} for four. ` +
      `${ctx.battingShort} advance to ${ctx.score} after ${ctx.overs} ov.${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.batterRuns === 0) {
    return (
      `Disciplined bowling from ${ctx.bowler} — ${ctx.striker} cannot break free on ${ctx.overLabel}. ` +
      `${ctx.battingShort} stay on ${ctx.score} (CRR ${ctx.runRate}).${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.batterRuns === 3) {
    return (
      `Placed into the deep by ${ctx.striker} off ${ctx.bowler} — sharp running yields three! ` +
      `${ctx.battingShort} ${ctx.score} (${ctx.overs} ov).${chaseSuffix}`
    ).slice(0, 580);
  }

  if (ctx.batterRuns === 2) {
    return (
      `Good placement and hustle from ${ctx.striker} for two off ${ctx.bowler}. ` +
      `${ctx.battingShort} are ${ctx.score} (${ctx.overs} ov, CRR ${ctx.runRate}).${chaseSuffix}`
    ).slice(0, 580);
  }

  return (
    `${ctx.striker} rotates strike with a single off ${ctx.bowler}. ` +
    `${ctx.battingShort} sit at ${ctx.score} (${ctx.overs} ov, CRR ${ctx.runRate}).${chaseSuffix}`
  ).slice(0, 580);
}

/**
 * Generates contextual AI cricket commentary for a delivery using the existing LLM config.
 * Falls back safely to deterministic context-grounded commentary on missing API key, timeout,
 * or provider errors.
 *
 * @param {object} ctx - Structured context from buildCommentaryContext()
 * @param {object} [options] - Optional overrides for testing
 * @returns {Promise<{ commentary: string, source: 'ai' | 'fallback' }>}
 */
export async function generateCommentaryText(ctx, options = {}) {
  const enabled = options.enabled ?? env.LLM_COMMENTARY_ENABLED;
  const eventsOnly = options.eventsOnly ?? env.LLM_COMMENTARY_EVENTS_ONLY;

  if (!enabled || (eventsOnly && !isKeyCommentaryEvent(ctx))) {
    return {
      commentary: buildFallbackCommentary(ctx),
      source: 'fallback',
    };
  }

  const chaseLine =
    ctx.target !== null
      ? `Target: ${ctx.target}, Runs Needed: ${ctx.runsNeeded}, Balls Left: ${ctx.ballsRemaining}, Required Run Rate: ${ctx.requiredRunRate}`
      : 'First innings (no target yet)';

  const prompt = [
    `Match Format: ${ctx.format} | Innings: ${ctx.innings}`,
    `Batting: ${ctx.battingTeam} (${ctx.score} in ${ctx.overs} ov, CRR ${ctx.runRate})`,
    `Bowling: ${ctx.bowlingTeam}`,
    chaseLine,
    `Delivery: ${ctx.overLabel} — ${ctx.bowler} to ${ctx.striker}`,
    `Outcome: ${ctx.isWicket ? `WICKET (${ctx.wicketType})` : ctx.extraType !== 'none' ? `${ctx.extraType} (${ctx.runsScored} total runs, ${ctx.batterRuns} off bat)` : `${ctx.batterRuns} run(s)`}`,
    `Recent deliveries: ${ctx.previousDeliveries.length > 0 ? ctx.previousDeliveries.join(', ') : 'First ball of innings'}`,
    `Situation: ${ctx.situation}`,
    'Write 1-2 crisp, energetic cricket broadcast commentary sentences strictly grounded in these facts. Do not invent fielders, venues, speeds, or stats not provided. Plain text only.',
  ].join('\n');

  const result = await callChatCompletion({
    messages: [
      {
        role: 'system',
        content:
          'You are an expert live cricket commentator for Krikbuzz Live. ' +
          'Deliver vivid, concise, varied commentary based strictly on the provided delivery facts. ' +
          'Never invent scores, wickets, player statistics, or unstated events.',
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.7,
    maxTokens: 120,
    timeoutMs: options.timeoutMs,
    enabled,
    feature: 'commentary',
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    model: options.model,
    fetchFn: options.fetchFn,
    client: options.client,
  });

  if (!result.ok) {
    return {
      commentary: buildFallbackCommentary(ctx),
      source: 'fallback',
    };
  }

  const cleaned = result.content.replace(/^["']|["']$/g, '').trim().slice(0, 580);
  if (!cleaned) {
    return {
      commentary: buildFallbackCommentary(ctx),
      source: 'fallback',
    };
  }

  return { commentary: cleaned, source: 'ai' };
}

/**
 * Orchestrates idempotent, asynchronous AI commentary generation for a persisted ball.
 * - Prevents duplicate work for the same `(matchId, seq)` via in-flight lock + DB check.
 * - Persists `aiCommentary`, `commentarySource`, and `commentaryGeneratedAt` to MongoDB.
 * - Never throws unhandled errors into the live scoreboard pipeline.
 *
 * @param {object} match - Match document
 * @param {object} ball - Newly persisted ball (serialized or doc)
 * @param {object} [options] - Optional overrides for testing
 * @returns {Promise<{ matchId: string, seq: number, ballId: string, commentary: string, commentarySource: 'ai' | 'fallback', generatedAt: Date } | null>}
 */
export async function generateAndPersistBallCommentary(match, ball, options = {}) {
  if (!match || !ball || typeof ball.seq !== 'number') {
    return null;
  }

  const publicMatchId = (ball.matchId || match.slug || String(match._id)).toLowerCase();
  const dedupeKey = `${publicMatchId}:${ball.seq}`;

  if (inFlightKeys.has(dedupeKey)) {
    return null;
  }

  inFlightKeys.add(dedupeKey);
  try {
    const ballFilter = ball.id
      ? { _id: ball.id }
      : { $or: [{ matchId: publicMatchId }, { match: match._id }], seq: ball.seq };

    const existingBall = await Ball.findOne(ballFilter)
      .select('_id aiCommentary commentarySource commentaryGeneratedAt')
      .lean();

    if (!existingBall) {
      return null;
    }

    // Prevent duplicate generation if commentary was already produced for this ball
    if (existingBall.aiCommentary && existingBall.commentarySource !== 'simulator') {
      return null;
    }

    const allBalls = await Ball.find({
      $or: [{ matchId: publicMatchId }, { match: match._id }],
      seq: { $lte: ball.seq },
    })
      .sort({ seq: 1 })
      .lean();

    const ctx = buildCommentaryContext(match, ball, allBalls);
    const result = await generateCommentaryText(ctx, options);
    const generatedAt = new Date();

    await Ball.updateOne(
      { _id: existingBall._id },
      {
        $set: {
          aiCommentary: result.commentary,
          commentarySource: result.source,
          commentaryGeneratedAt: generatedAt,
        },
      }
    );

    return {
      matchId: publicMatchId,
      seq: ball.seq,
      ballId: String(existingBall._id),
      commentary: result.commentary,
      commentarySource: result.source,
      generatedAt,
    };
  } finally {
    inFlightKeys.delete(dedupeKey);
  }
}
