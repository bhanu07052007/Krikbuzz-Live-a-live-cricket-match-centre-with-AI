/**
 * Pure, reusable cricket score calculation engine.
 *
 * Uses legal delivery counts as the single source of truth for overs and run rate.
 * Never performs ordinary decimal arithmetic on over strings (e.g. 0.5 + 0.1 = 1.0, not 0.6).
 */

/**
 * Converts a legal ball count into standard cricket over notation.
 * Examples:
 *  - 0  -> "0.0"
 *  - 5  -> "0.5"
 *  - 6  -> "1.0"
 *  - 8  -> "1.2"
 *  - 14 -> "2.2"
 *
 * @param {number} legalBalls
 * @returns {string} Cricket over string (e.g. "2.2")
 */
export function formatOvers(legalBalls) {
  const safeBalls = Number.isInteger(legalBalls) && legalBalls > 0 ? legalBalls : 0;
  const completedOvers = Math.floor(safeBalls / 6);
  const ballsInCurrentOver = safeBalls % 6;
  return `${completedOvers}.${ballsInCurrentOver}`;
}

/**
 * Converts cricket over notation string (e.g. "2.2") to a numeric representation
 * matching the existing Match.team.overs field (2.2).
 *
 * @param {number} legalBalls
 * @returns {number}
 */
export function oversToNumber(legalBalls) {
  return Number(formatOvers(legalBalls));
}

/**
 * Calculates the current run rate safely (handles 0 legal balls).
 *
 * Formula: Run Rate = Total Runs / (Legal Balls / 6)
 *
 * @param {number} totalRuns
 * @param {number} legalBalls
 * @returns {number} Run rate rounded to 2 decimal places
 */
export function calculateRunRate(totalRuns, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  const oversFloat = legalBalls / 6;
  return Number((totalRuns / oversFloat).toFixed(2));
}

/**
 * Determines whether a persisted ball document counts as a legal delivery.
 * Works with both Day 2 fields (`isLegal`, `extraType`) and legacy Day 1 fields (`extras.type`).
 *
 * @param {object} ball
 * @returns {boolean}
 */
export function isLegalDelivery(ball) {
  if (typeof ball?.isLegal === 'boolean') {
    return ball.isLegal;
  }
  const extraType = ball?.extraType || ball?.extras?.type || 'none';
  return extraType !== 'wide' && extraType !== 'no-ball';
}

/**
 * Computes total runs scored from a single delivery document.
 *
 * @param {object} ball
 * @returns {number}
 */
export function getBallTotalRuns(ball) {
  if (typeof ball?.totalRuns === 'number' && Number.isFinite(ball.totalRuns)) {
    return ball.totalRuns;
  }
  const batter = Number(ball?.batterRuns ?? ball?.runs ?? 0);
  const extra = Number(ball?.extraRuns ?? ball?.extras?.runs ?? 0);
  return batter + extra;
}

/**
 * Calculates complete innings scoreboard metrics from an array of Ball documents.
 *
 * @param {Array<object>} balls
 * @param {number} [inningsFilter] - Optional innings number to filter by
 * @returns {{
 *   totalRuns: number,
 *   wickets: number,
 *   legalBalls: number,
 *   overs: string,
 *   oversNumber: number,
 *   runRate: number,
 *   batterRuns: number,
 *   extraRuns: number,
 *   totalDeliveries: number,
 *   lastSeq: number,
 * }}
 */
export function calculateScore(balls = [], inningsFilter = null) {
  let totalRuns = 0;
  let batterRuns = 0;
  let extraRuns = 0;
  let wickets = 0;
  let legalBalls = 0;
  let totalDeliveries = 0;
  let lastSeq = 0;

  for (const ball of balls) {
    if (inningsFilter !== null && ball.innings !== inningsFilter) {
      continue;
    }

    const bBatter = Number(ball?.batterRuns ?? ball?.runs ?? 0);
    const bExtra = Number(ball?.extraRuns ?? ball?.extras?.runs ?? 0);
    const bTotal = getBallTotalRuns(ball);

    batterRuns += bBatter;
    extraRuns += bExtra;
    totalRuns += bTotal;
    totalDeliveries += 1;

    if (isLegalDelivery(ball)) {
      legalBalls += 1;
    }

    if (ball?.isWicket) {
      wickets += 1;
    }

    if (typeof ball?.seq === 'number' && ball.seq > lastSeq) {
      lastSeq = ball.seq;
    }
  }

  return {
    totalRuns,
    wickets: Math.min(wickets, 10),
    legalBalls,
    overs: formatOvers(legalBalls),
    oversNumber: oversToNumber(legalBalls),
    runRate: calculateRunRate(totalRuns, legalBalls),
    batterRuns,
    extraRuns,
    totalDeliveries,
    lastSeq,
  };
}
