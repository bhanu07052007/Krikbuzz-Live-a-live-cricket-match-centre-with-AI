import { formatOvers } from './scoreCalculator.js';
import { evaluateMatchState, FORMAT_BENCHMARKS } from './matchState.js';

export { FORMAT_BENCHMARKS };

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
  const safeBalls = Array.isArray(balls) ? balls : [];
  const state = evaluateMatchState(match, safeBalls);
  const {
    format,
    benchmark,
    teamAName,
    teamAShort,
    teamBName,
    teamBShort,
    currentInnings,
    isTeamABatting,
    battingScore,
    previousInningsScore,
    ballsBowled,
    ballsRemaining,
    wicketsLost,
    wicketsRemaining,
    currentRunRate,
    overs: oversStr,
    isChase,
    hasValidTarget,
    target,
    runsRemaining,
    requiredRunRate,
    isMatchComplete,
    matchStatus,
    winnerTeam,
    winnerName,
    isTie,
    resultSummary,
  } = state;

  const hasEnoughMatchInfo = Boolean(match && match.teamA && match.teamB);
  const totalLegalBalls = benchmark.totalBalls;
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
      runsRemaining: null,
      ballsRemaining,
      requiredRunRate: null,
      currentRunRate: 0,
      wicketsRemaining,
      matchStatus: match?.status === 'completed' ? 'completed' : 'live',
      isMatchComplete: false,
      winnerTeam: null,
      winnerName: null,
      resultSummary: '',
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

  // Case 2: Chasing innings (2nd or 4th innings) with a VALID target from previous innings
  if (isChase && hasValidTarget) {
    let battingWinProb;
    let phase = 'chase';
    let summary;

    if (isMatchComplete && !isTie && runsRemaining === 0) {
      battingWinProb = 100;
      phase = 'completed';
      summary = resultSummary;
    } else if (isMatchComplete && isTie) {
      battingWinProb = 50;
      phase = 'tied';
      summary = resultSummary;
    } else if (isMatchComplete && previousInningsScore) {
      battingWinProb = 0;
      phase = 'completed';
      summary = resultSummary;
    } else {
      const progress = clamp(ballsBowled / totalLegalBalls, 0, 1);
      const runRateDiff =
        (ballsBowled > 0 ? currentRunRate : benchmark.parRunRate) - requiredRunRate;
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
      summary = `${isTeamABatting ? teamAShort : teamBShort} need ${runsRemaining} off ${ballsRemaining} ball(s) (RRR ${requiredRunRate.toFixed(2)}, CRR ${currentRunRate.toFixed(2)}, ${wicketsRemaining} wkts left). Edge: ${leader}.`;
    }

    const rawTeamAProb = isTeamABatting ? battingWinProb : 100 - battingWinProb;
    const { teamAWinProb, teamBWinProb } = normalizePair(rawTeamAProb);

    const projectedScore =
      isMatchComplete
        ? battingScore.totalRuns
        : ballsBowled > 0
          ? Math.round(
              battingScore.totalRuns +
                ((currentRunRate * ballsRemaining) / 6) * clamp(wicketsRemaining / 10, 0.25, 1)
            )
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
      runsNeeded: runsRemaining,
      runsRemaining,
      ballsRemaining,
      requiredRunRate,
      currentRunRate,
      wicketsRemaining,
      matchStatus,
      isMatchComplete,
      winnerTeam,
      winnerName,
      resultSummary,
      phase,
      modelVersion: MODEL_VERSION,
      summary,
      factors: [
        { label: 'Target', value: String(target) },
        {
          label: isMatchComplete ? 'Result' : 'Need',
          value: isMatchComplete
            ? resultSummary
            : `${runsRemaining} off ${ballsRemaining} balls`,
        },
        {
          label: 'CRR vs RRR',
          value: `${currentRunRate.toFixed(2)} vs ${requiredRunRate.toFixed(2)}`,
        },
        { label: 'Wickets in Hand', value: `${wicketsRemaining}/10` },
      ],
    };
  }

  // Case 3: First innings (or 3rd innings setting a target, or missing target)
  const progress = clamp(ballsBowled / totalLegalBalls, 0, 1);
  const blendWeight = clamp(ballsBowled / 24, 0, 1);
  const blendedRunRate =
    blendWeight * currentRunRate + (1 - blendWeight) * benchmark.parRunRate;

  const wicketFactor = clamp(0.45 + 0.55 * (wicketsRemaining / 10), 0.35, 1.0);
  const projectedRemainingRuns = blendedRunRate * (ballsRemaining / 6) * wicketFactor;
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
    runsRemaining: null,
    ballsRemaining,
    requiredRunRate: null,
    currentRunRate,
    wicketsRemaining,
    matchStatus,
    isMatchComplete,
    winnerTeam,
    winnerName,
    resultSummary,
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
