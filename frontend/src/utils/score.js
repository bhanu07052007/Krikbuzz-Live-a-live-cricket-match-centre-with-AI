/**
 * Mirrors backend cricket score calculation rules so the live scoreboard
 * derives runs, wickets, overs, and run rate purely from received deliveries.
 */
export function formatOvers(legalBalls) {
  const safeBalls = Number.isInteger(legalBalls) && legalBalls > 0 ? legalBalls : 0;
  return `${Math.floor(safeBalls / 6)}.${safeBalls % 6}`;
}

export function calculateRunRate(totalRuns, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return '0.00';
  return (totalRuns / (legalBalls / 6)).toFixed(2);
}

export function computeInningsScore(balls, targetInnings) {
  const inningsBalls = targetInnings
    ? balls.filter((b) => b.innings === targetInnings)
    : balls;

  let totalRuns = 0;
  let wickets = 0;
  let legalBalls = 0;
  let extras = 0;

  for (const b of inningsBalls) {
    const ballTotal =
      typeof b.totalRuns === 'number'
        ? b.totalRuns
        : (b.batterRuns ?? 0) + (b.extraRuns ?? 0);
    totalRuns += ballTotal;
    extras += b.extraRuns ?? 0;

    if (b.isLegal) {
      legalBalls += 1;
    }
    if (b.isWicket) {
      wickets += 1;
    }
  }

  return {
    totalRuns,
    wickets: Math.min(wickets, 10),
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(totalRuns, legalBalls),
    extras,
    totalDeliveries: inningsBalls.length,
  };
}

export function getBallBadge(ball) {
  if (ball.isWicket) return { label: 'W', variant: 'wicket' };
  if (ball.extraType === 'wide') return { label: `${ball.totalRuns}WD`, variant: 'extra' };
  if (ball.extraType === 'no-ball') return { label: `${ball.totalRuns}NB`, variant: 'extra' };
  if (ball.extraType === 'bye') return { label: `${ball.extraRuns}B`, variant: 'extra' };
  if (ball.extraType === 'leg-bye') return { label: `${ball.extraRuns}LB`, variant: 'extra' };
  if (ball.totalRuns === 6) return { label: '6', variant: 'six' };
  if (ball.totalRuns === 4) return { label: '4', variant: 'four' };
  if (ball.totalRuns === 0) return { label: '•', variant: 'dot' };
  return { label: String(ball.totalRuns), variant: 'run' };
}
