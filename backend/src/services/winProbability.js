import { calculateScore, formatOvers } from './scoreCalculator.js';

/**
 * Format-specific benchmarks used by the transparent win-probability model.
 * These are baseline par rates, NOT hidden AI weights.
 */
export const FORMAT_BENCHMARKS = {
  T20: { totalOvers: 20, totalBalls: 120, parScore: 165, parRunRate: 8.25 },
  ODI: { totalOvers: 50, totalBalls: 300, parScore: 275, parRunRate: 5.5 },
  TEST: { totalOvers: 90, totalBalls: 540, parScore: 320, parRunRate: 3.55 },
};

const MODEL_VERSION = 'v1-transparent-logistic';

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

/**
 * Rounds Team A probability to 1 decimal place and derives Team B as exact complement
 * so `teamAWinProb + teamBWinProb` ALWAYS equals exactly 100.
 */
function normalizePair(rawTeamAProb) {
  const safeA = Number.isFinite(rawTeamAProb) ? clamp(rawTeamAProb, 0, 100) : 50;
  const teamAWinProb = Math.round(safeA * 10) / 10;
  const teamBWinProb = Math.round((100 - teamAWinProb) * 10) / 10;
  return { teamAWinProb, teamBWinProb };
}

/**
 * Calculates a transparent, explainable match win probability snapshot
 * from match metadata and persisted deliveries.
 *
 * Handles incomplete match information, pre-match states, 1st innings projections,
 * 2nd innings chases (CRR vs RRR), and terminal results safely.
 *
 * @param {object} match - Match document (plain object or Mongoose doc)
 * @param {Array<object>} balls - All persisted deliveries for the match
 * @returns {object} Prediction payload with probabilities summing to exactly 100
 */
export function calculateWinProbability(match, balls = []) {
  const format = FORMAT_BENCHMARKS[match?.format] ? match.format : 'T20';
  const benchmark = FORMAT_BENCHMARKS[format];
  const safeBalls = Array.isArray(balls) ? balls : [];

  const teamAName = match?.teamA?.name || 'Team A';
  const teamAShort = match?.teamA?.shortName || 'TMA';
  const teamBName = match?.teamB?.name || 'Team B';
  const teamBShort = match?.teamB?.shortName || 'TMB';

  // Determine current innings from latest ball or match snapshot
  const latestBall = safeBalls.length > 0 ? safeBalls[safeBalls.length - 1] : null;
  const currentInnings = Number(latestBall?.innings ?? match?.currentInnings ?? 1);
  const isTeamABatting = currentInnings % 2 === 1;

  const battingScore = calculateScore(safeBalls, currentInnings);
  const previousInningsScore =
    currentInnings > 1 ? calculateScore(safeBalls, currentInnings - 1) : null;

  const hasEnoughMatchInfo = Boolean(match && match.teamA && match.teamB);
  const totalLegalBalls = benchmark.totalBalls;
  const ballsBowled = battingScore.legalBalls;
  const ballsRemaining = Math.max(0, totalLegalBalls - ballsBowled);
  const wicketsLost = battingScore.wickets;
  const wicketsRemaining = Math.max(0, 10 - wicketsLost);
  const currentRunRate = battingScore.runRate;
  const oversStr = formatOvers(ballsBowled);
  const currentOver = Math.floor(ballsBowled / 6);

  // Case 1: Incomplete match info or no deliveries yet -> balanced 50/50
  if (!hasEnoughMatchInfo || (safeBalls.length === 0 && ballsBowled === 0 && currentInnings === 1)) {
    const { teamAWinProb, teamBWinProb } = normalizePair(50);
    return {
      innings: currentInnings,
      over: currentOver,
      overs: oversStr,
      battingTeam: isTeamABatting ? teamAShort : teamBShort,
      teamA: { name: teamAName, shortName: teamAShort, winProb: teamAWinProb },
      teamB: { name: teamBName, shortName: teamBShort, winProb: teamBWinProb },
      teamAWinProb,
      teamBWinProb,
      projectedScore: benchmark.parScore,
      target: null,
      runsNeeded: null,
      ballsRemaining,
      requiredRunRate: null,
      currentRunRate: 0,
      wicketsRemaining,
      phase: 'pre-match',
      modelVersion: MODEL_VERSION,
      summary: hasEnoughMatchInfo
        ? `Even contest (50/50) ahead of the first ball. Baseline ${format} par score is ${benchmark.parScore}.`
        : 'Insufficient match information available; defaulting to an even 50/50 baseline.',
      factors: [
        { label: 'Model', value: `Transparent logistic resource model (${format})` },
        { label: 'Par Score', value: String(benchmark.parScore) },
        { label: 'Status', value: 'Awaiting live deliveries' },
      ],
    };
  }

  // Case 2: Chasing innings (2nd or 4th innings) with a target from previous innings
  const isChase = currentInnings % 2 === 0 && previousInningsScore !== null;
  if (isChase) {
    const target = previousInningsScore.totalRuns + 1;
    const runsNeeded = Math.max(0, target - battingScore.totalRuns);
    const requiredRunRate =
      ballsRemaining > 0 ? Number(((runsNeeded * 6) / ballsRemaining).toFixed(2)) : runsNeeded > 0 ? 99.99 : 0;

    let battingWinProb;
    let phase = 'chase';
    let summary;

    if (runsNeeded <= 0) {
      battingWinProb = 100;
      phase = 'completed';
      summary = `${isTeamABatting ? teamAName : teamBName} reached the target of ${target} with ${wicketsRemaining} wicket(s) in hand.`;
    } else if (ballsRemaining <= 0 || wicketsRemaining <= 0) {
      if (battingScore.totalRuns === previousInningsScore.totalRuns) {
        battingWinProb = 50;
        phase = 'tied';
        summary = `Scores are level at ${battingScore.totalRuns} — match tied (50/50).`;
      } else {
        battingWinProb = 0;
        phase = 'completed';
        summary = `${isTeamABatting ? teamBName : teamAName} successfully defended ${previousInningsScore.totalRuns} by ${runsNeeded - 1} run(s).`;
      }
    } else {
      // Transparent chase logit combining:
      //  1. Run-rate margin (CRR - RRR) weighted by chase progress
      //  2. Wickets-in-hand advantage vs expected wicket decay
      //  3. Runs-per-ball pressure relative to par scoring
      const progress = clamp(ballsBowled / totalLegalBalls, 0, 1);
      const runRateDiff = (ballsBowled > 0 ? currentRunRate : benchmark.parRunRate) - requiredRunRate;
      const expectedWicketsLost = progress * 6.5;
      const wicketAdvantage = expectedWicketsLost - wicketsLost;
      const rrrPressure = (benchmark.parRunRate * 1.15 - requiredRunRate) * 0.24;

      const logit =
        rrrPressure +
        runRateDiff * (0.08 + progress * 0.14) +
        wicketAdvantage * 0.34;

      battingWinProb = clamp(sigmoid(logit) * 100, 1, 99);

      const leader =
        battingWinProb >= 50
          ? isTeamABatting
            ? teamAShort
            : teamBShort
          : isTeamABatting
            ? teamBShort
            : teamAShort;
      summary = `${isTeamABatting ? teamAShort : teamBShort} need ${runsNeeded} off ${ballsRemaining} ball(s) (RRR ${requiredRunRate.toFixed(2)}, CRR ${currentRunRate.toFixed(2)}, ${wicketsRemaining} wkts left). Edge: ${leader}.`;
    }

    const rawTeamAProb = isTeamABatting ? battingWinProb : 100 - battingWinProb;
    const { teamAWinProb, teamBWinProb } = normalizePair(rawTeamAProb);

    const projectedScore =
      ballsBowled > 0
        ? Math.round(battingScore.totalRuns + (currentRunRate * ballsRemaining) / 6 * clamp(wicketsRemaining / 10, 0.25, 1))
        : benchmark.parScore;

    return {
      innings: currentInnings,
      over: currentOver,
      overs: oversStr,
      battingTeam: isTeamABatting ? teamAShort : teamBShort,
      teamA: { name: teamAName, shortName: teamAShort, winProb: teamAWinProb },
      teamB: { name: teamBName, shortName: teamBShort, winProb: teamBWinProb },
      teamAWinProb,
      teamBWinProb,
      projectedScore,
      target,
      runsNeeded,
      ballsRemaining,
      requiredRunRate,
      currentRunRate,
      wicketsRemaining,
      phase,
      modelVersion: MODEL_VERSION,
      summary,
      factors: [
        { label: 'Target', value: String(target) },
        { label: 'Need', value: `${runsNeeded} off ${ballsRemaining} balls` },
        { label: 'CRR vs RRR', value: `${currentRunRate.toFixed(2)} vs ${requiredRunRate.toFixed(2)}` },
        { label: 'Wickets in Hand', value: `${wicketsRemaining}/10` },
      ],
    };
  }

  // Case 3: First innings (or 3rd innings setting a target)
  const progress = clamp(ballsBowled / totalLegalBalls, 0, 1);
  // Blend actual run rate with format par early in the innings to avoid extreme 1-ball swings
  const blendWeight = clamp(ballsBowled / 24, 0, 1);
  const blendedRunRate =
    blendWeight * currentRunRate + (1 - blendWeight) * benchmark.parRunRate;

  // Wicket resource multiplier reduces projected runs when wickets fall early
  const wicketFactor = clamp(0.45 + 0.55 * (wicketsRemaining / 10), 0.35, 1.0);
  const projectedRemainingRuns = (blendedRunRate * (ballsRemaining / 6)) * wicketFactor;
  const projectedScore =
    wicketsRemaining === 0 || ballsRemaining === 0
      ? battingScore.totalRuns
      : Math.round(battingScore.totalRuns + projectedRemainingRuns);

  const scoreDelta = projectedScore - benchmark.parScore;
  const expectedWicketsLost = progress * 6.0;
  const wicketBonus = (expectedWicketsLost - wicketsLost) * 0.22;
  const logit = scoreDelta * 0.032 + wicketBonus;

  const battingWinProb = clamp(sigmoid(logit) * 100, 5, 95);
  const rawTeamAProb = isTeamABatting ? battingWinProb : 100 - battingWinProb;
  const { teamAWinProb, teamBWinProb } = normalizePair(rawTeamAProb);

  const projectedDiffLabel =
    scoreDelta >= 0 ? `+${scoreDelta} above par` : `${scoreDelta} below par`;

  const summary = `${isTeamABatting ? teamAShort : teamBShort} projected to finish around ${projectedScore} (${projectedDiffLabel} ${benchmark.parScore}) with ${wicketsRemaining} wicket(s) remaining.`;

  return {
    innings: currentInnings,
    over: currentOver,
    overs: oversStr,
    battingTeam: isTeamABatting ? teamAShort : teamBShort,
    teamA: { name: teamAName, shortName: teamAShort, winProb: teamAWinProb },
    teamB: { name: teamBName, shortName: teamBShort, winProb: teamBWinProb },
    teamAWinProb,
    teamBWinProb,
    projectedScore,
    target: null,
    runsNeeded: null,
    ballsRemaining,
    requiredRunRate: null,
    currentRunRate,
    wicketsRemaining,
    phase: 'first-innings',
    modelVersion: MODEL_VERSION,
    summary,
    factors: [
      { label: 'Current Score', value: `${battingScore.totalRuns}/${wicketsLost} (${oversStr} ov)` },
      { label: 'Run Rate', value: `${currentRunRate.toFixed(2)} (par ${benchmark.parRunRate.toFixed(2)})` },
      { label: 'Projected Total', value: `${projectedScore} (${projectedDiffLabel})` },
      { label: 'Wickets in Hand', value: `${wicketsRemaining}/10` },
    ],
  };
}
