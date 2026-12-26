import { calculateScore, formatOvers } from './scoreCalculator.js';

export const FORMAT_BENCHMARKS = {
  T20: { totalOvers: 20, totalBalls: 120, parScore: 165, parRunRate: 8.25 },
  ODI: { totalOvers: 50, totalBalls: 300, parScore: 275, parRunRate: 5.5 },
  TEST: { totalOvers: 90, totalBalls: 540, parScore: 320, parRunRate: 3.55 },
};

/**
 * Single source of truth for cricket match & chase state calculation.
 *
 * Strictly distinguishes:
 *  - `target`: original chase target (null when missing/not set; always >= 1 when valid)
 *  - `runsRemaining`: runs still needed to win (0 once target is reached/exceeded)
 *
 * An uninitialized or missing target never triggers a fabricated winner.
 *
 * @param {object} match - Match document (plain object or Mongoose doc)
 * @param {Array<object>} balls - All persisted deliveries for the match
 * @param {object} [options] - Optional overrides (e.g. { maxOversPerInnings })
 */
export function evaluateMatchState(match, balls = [], options = {}) {
  const format = FORMAT_BENCHMARKS[match?.format] ? match.format : 'T20';
  const benchmark = FORMAT_BENCHMARKS[format];
  const maxOvers =
    Number.isFinite(options.maxOversPerInnings) && options.maxOversPerInnings > 0
      ? options.maxOversPerInnings
      : benchmark.totalOvers;
  const maxLegalBalls = maxOvers * 6;

  const safeBalls = Array.isArray(balls) ? balls : [];
  const teamAName = match?.teamA?.name || 'Team A';
  const teamAShort = match?.teamA?.shortName || 'TMA';
  const teamBName = match?.teamB?.name || 'Team B';
  const teamBShort = match?.teamB?.shortName || 'TMB';

  const latestBall = safeBalls.length > 0 ? safeBalls[safeBalls.length - 1] : null;
  const currentInnings = Number(latestBall?.innings ?? match?.currentInnings ?? 1);
  const isTeamABatting = currentInnings % 2 === 1;
  const battingTeamName = isTeamABatting ? teamAName : teamBName;
  const battingTeamShort = isTeamABatting ? teamAShort : teamBShort;
  const bowlingTeamName = isTeamABatting ? teamBName : teamAName;
  const bowlingTeamShort = isTeamABatting ? teamBShort : teamAShort;

  const battingScore = calculateScore(safeBalls, currentInnings);
  const wicketsLost = Math.min(10, battingScore.wickets);
  const wicketsRemaining = Math.max(0, 10 - wicketsLost);
  const ballsBowled = battingScore.legalBalls;
  const ballsRemaining = Math.max(0, maxLegalBalls - ballsBowled);
  const overs = formatOvers(ballsBowled);

  const isChase = currentInnings % 2 === 0;
  const previousInningsScore = isChase
    ? calculateScore(safeBalls, currentInnings - 1)
    : null;

  // Target is valid ONLY when the preceding innings actually has recorded deliveries
  // (avoids confusing an uninitialized/missing target of 0 with 0 runs remaining).
  const hasValidTarget = Boolean(
    isChase &&
      previousInningsScore &&
      previousInningsScore.totalDeliveries > 0 &&
      Number.isFinite(previousInningsScore.totalRuns) &&
      previousInningsScore.totalRuns >= 0
  );

  const target = hasValidTarget ? previousInningsScore.totalRuns + 1 : null;
  const runsRemaining = hasValidTarget
    ? Math.max(0, target - battingScore.totalRuns)
    : null;
  const requiredRunRate = hasValidTarget
    ? ballsRemaining > 0
      ? Number(((runsRemaining * 6) / ballsRemaining).toFixed(2))
      : runsRemaining > 0
        ? 99.99
        : 0
    : null;

  let isInningsComplete = false;
  let isMatchComplete = false;
  let matchStatus = match?.status === 'completed' ? 'completed' : 'live';
  let winnerTeam = null; // 'teamA' | 'teamB' | 'tie' | null
  let winnerName = null;
  let isTie = false;
  let resultSummary = match?.resultSummary || '';

  if (isChase && hasValidTarget) {
    if (battingScore.totalRuns >= target) {
      // Successful chase (exact target or exceeded) — match ends immediately!
      isInningsComplete = true;
      isMatchComplete = true;
      matchStatus = 'completed';
      winnerTeam = isTeamABatting ? 'teamA' : 'teamB';
      winnerName = battingTeamName;
      resultSummary = `${winnerName.toUpperCase()} WON BY ${wicketsRemaining} WICKET${
        wicketsRemaining === 1 ? '' : 'S'
      }`;
    } else if (wicketsLost >= 10 || ballsRemaining <= 0) {
      isInningsComplete = true;
      isMatchComplete = true;
      matchStatus = 'completed';
      if (battingScore.totalRuns === previousInningsScore.totalRuns) {
        isTie = true;
        winnerTeam = 'tie';
        winnerName = null;
        resultSummary = `MATCH TIED (${battingScore.totalRuns} EACH)`;
      } else {
        const runsMargin = previousInningsScore.totalRuns - battingScore.totalRuns;
        winnerTeam = isTeamABatting ? 'teamB' : 'teamA';
        winnerName = bowlingTeamName;
        resultSummary = `${winnerName.toUpperCase()} WON BY ${runsMargin} RUN${
          runsMargin === 1 ? '' : 'S'
        }`;
      }
    }
  } else {
    isInningsComplete = wicketsLost >= 10 || ballsRemaining <= 0;
  }

  return {
    format,
    benchmark,
    maxOvers,
    maxLegalBalls,
    currentInnings,
    isTeamABatting,
    teamAName,
    teamAShort,
    teamBName,
    teamBShort,
    battingTeamName,
    battingTeamShort,
    bowlingTeamName,
    bowlingTeamShort,
    battingScore,
    previousInningsScore,
    wicketsLost,
    wicketsRemaining,
    ballsBowled,
    ballsRemaining,
    overs,
    currentRunRate: battingScore.runRate,
    isChase,
    hasValidTarget,
    target,
    runsRemaining,
    requiredRunRate,
    isInningsComplete,
    isMatchComplete,
    matchStatus,
    winnerTeam,
    winnerName,
    isTie,
    resultSummary,
  };
}
