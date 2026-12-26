import { env } from '../config/env.js';
import { calculateScore, formatOvers } from './scoreCalculator.js';
import { calculateWinProbability, FORMAT_BENCHMARKS } from './winProbability.js';
import { callChatCompletion } from './llmClient.js';

/**
 * Computes detailed, verified batting and bowling statistics purely from persisted Ball docs.
 */
function aggregatePlayerStats(balls = []) {
  const batters = new Map();
  const bowlers = new Map();

  for (const b of balls) {
    const batterName = b.striker || 'Unknown';
    const bowlerName = b.bowler || 'Unknown';
    const extraType = b.extraType ?? b.extras?.type ?? 'none';
    const batterRuns = Number(b.batterRuns ?? b.runs ?? 0);
    const totalRuns = Number(
      typeof b.totalRuns === 'number'
        ? b.totalRuns
        : batterRuns + Number(b.extraRuns ?? b.extras?.runs ?? 0)
    );
    const isLegal =
      typeof b.isLegal === 'boolean'
        ? b.isLegal
        : extraType !== 'wide' && extraType !== 'no-ball';
    const countsAsBallFaced = extraType !== 'wide';
    const isBowlerWicket =
      Boolean(b.isWicket) && b.wicketType !== 'run-out' && b.wicketType !== 'retired';

    if (!batters.has(batterName)) {
      batters.set(batterName, { name: batterName, runs: 0, balls: 0, fours: 0, sixes: 0 });
    }
    const bat = batters.get(batterName);
    bat.runs += batterRuns;
    if (countsAsBallFaced) bat.balls += 1;
    if (batterRuns === 4) bat.fours += 1;
    if (batterRuns === 6) bat.sixes += 1;

    if (!bowlers.has(bowlerName)) {
      bowlers.set(bowlerName, { name: bowlerName, wickets: 0, runsConceded: 0, legalBalls: 0 });
    }
    const bowl = bowlers.get(bowlerName);
    if (isLegal) bowl.legalBalls += 1;
    if (extraType !== 'bye' && extraType !== 'leg-bye') {
      bowl.runsConceded += totalRuns;
    }
    if (isBowlerWicket) bowl.wickets += 1;
  }

  const battingList = [...batters.values()].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bowlingList = [...bowlers.values()].sort(
    (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded
  );

  return { battingList, bowlingList };
}

/**
 * Builds a complete, fact-grounded snapshot of the current match from MongoDB records.
 * Used as the single source of truth for both the LLM prompt and the fallback Q&A engine.
 */
export function buildMatchContext(match, allBalls = []) {
  const safeBalls = Array.isArray(allBalls) ? allBalls : [];
  const format = FORMAT_BENCHMARKS[match?.format] ? match.format : 'T20';
  const benchmark = FORMAT_BENCHMARKS[format];

  const latestBall = safeBalls.length > 0 ? safeBalls[safeBalls.length - 1] : null;
  const currentInnings = Number(latestBall?.innings ?? match?.currentInnings ?? 1);
  const isTeamABatting = currentInnings % 2 === 1;

  const battingTeam = isTeamABatting ? match?.teamA : match?.teamB;
  const bowlingTeam = isTeamABatting ? match?.teamB : match?.teamA;

  const inningsBalls = safeBalls.filter((b) => b.innings === currentInnings);
  const score = calculateScore(inningsBalls, currentInnings);
  const prediction = calculateWinProbability(match, safeBalls);

  const isChase = currentInnings % 2 === 0 && safeBalls.some((b) => b.innings === currentInnings - 1);
  const prevScore = isChase ? calculateScore(safeBalls, currentInnings - 1) : null;
  const target = isChase && prevScore ? prevScore.totalRuns + 1 : null;
  const runsRequired = target !== null ? Math.max(0, target - score.totalRuns) : null;
  const ballsRemaining = Math.max(0, benchmark.totalBalls - score.legalBalls);
  const oversRemaining = formatOvers(ballsRemaining);
  const requiredRunRate =
    target !== null && ballsRemaining > 0
      ? Number(((runsRequired * 6) / ballsRemaining).toFixed(2))
      : target !== null && runsRequired > 0
        ? 99.99
        : null;

  const { battingList, bowlingList } = aggregatePlayerStats(safeBalls);
  const topScorer = battingList[0] || null;
  const topBowler = bowlingList.find((b) => b.wickets > 0) || bowlingList[0] || null;

  const recentDeliveries = safeBalls.slice(-8).map((b) => {
    const label = `${b.over}.${b.ballInOver ?? 0}`;
    if (b.isWicket) return `${label} W (${b.striker} ${b.wicketType} b ${b.bowler})`;
    const runs = b.totalRuns ?? b.batterRuns ?? b.runs ?? 0;
    const extraType = b.extraType ?? b.extras?.type ?? 'none';
    const extraTag = extraType !== 'none' ? ` ${extraType}` : '';
    return `${label} ${runs}${extraTag} (${b.bowler} to ${b.striker})`;
  });

  // Compute previous over summary from persisted balls
  const latestOver = Number(latestBall?.over ?? 0);
  const previousOverNumber = latestOver > 0 ? latestOver - 1 : null;
  let previousOverSummary = null;
  if (previousOverNumber !== null) {
    const prevOverBalls = inningsBalls.filter((b) => Number(b.over) === previousOverNumber);
    if (prevOverBalls.length > 0) {
      const runs = prevOverBalls.reduce(
        (sum, b) => sum + Number(b.totalRuns ?? (b.batterRuns ?? b.runs ?? 0) + (b.extraRuns ?? b.extras?.runs ?? 0)),
        0
      );
      const wickets = prevOverBalls.filter((b) => b.isWicket).length;
      const events = prevOverBalls.map((b) => {
        if (b.isWicket) return 'W';
        const extraType = b.extraType ?? b.extras?.type ?? 'none';
        if (extraType === 'wide') return 'WD';
        if (extraType === 'no-ball') return 'NB';
        return String(b.totalRuns ?? b.batterRuns ?? b.runs ?? 0);
      });
      previousOverSummary = {
        over: previousOverNumber,
        runs,
        wickets,
        events,
      };
    }
  }

  return {
    matchId: match?.slug || String(match?._id || ''),
    title: match?.title || 'Live Match',
    format,
    status: match?.status || 'live',
    venue: match?.venue || 'Not specified',
    currentInnings,
    battingTeamName: battingTeam?.name || 'Batting Team',
    battingTeamShort: battingTeam?.shortName || 'BAT',
    bowlingTeamName: bowlingTeam?.name || 'Bowling Team',
    bowlingTeamShort: bowlingTeam?.shortName || 'BOWL',
    totalDeliveries: safeBalls.length,
    score: score.totalRuns,
    wickets: score.wickets,
    wicketsRemaining: Math.max(0, 10 - score.wickets),
    overs: score.overs,
    totalOvers: benchmark.totalOvers,
    oversRemaining,
    ballsRemaining,
    currentRunRate: score.runRate,
    target,
    runsRequired,
    requiredRunRate,
    striker: latestBall?.striker || null,
    nonStriker: latestBall?.nonStriker || null,
    currentBowler: latestBall?.bowler || null,
    topScorer,
    topBowler,
    battingLeaders: battingList.slice(0, 5),
    bowlingLeaders: bowlingList.slice(0, 5),
    recentDeliveries,
    previousOverSummary,
    prediction,
  };
}

/**
 * Generates a truthful, cricket-aware answer using only verified match context
 * when the external LLM API key is missing or temporarily unavailable.
 */
export function buildFallbackMatchAnswer(question, ctx) {
  const q = String(question || '').toLowerCase();

  if (ctx.totalDeliveries === 0) {
    return (
      `${ctx.title} (${ctx.format}) has no recorded deliveries yet. ` +
      `Current score is 0/0 in 0.0 overs. Once balls are bowled, I can answer detailed stats and match-situation questions.`
    );
  }

  // Who is currently batting / striker / crease?
  if (/(who.*batting|on strike|striker|at the crease|current batter|current batsman|non.?striker)/.test(q)) {
    const batters = [ctx.striker, ctx.nonStriker].filter(Boolean).join(' and ');
    return (
      `${ctx.battingTeamName} are currently batting at ${ctx.score}/${ctx.wickets} (${ctx.overs} ov). ` +
      `On the last delivery, ${batters || ctx.striker || 'the current batters'} were at the crease facing ${ctx.currentBowler || 'the bowler'}.`
    );
  }

  // Required runs / target / chase / RRR
  if (/(required|needed|to win|target|chase|rrr)/.test(q)) {
    if (ctx.target === null) {
      return (
        `This is currently innings ${ctx.currentInnings} (${ctx.battingTeamName} batting first at ${ctx.score}/${ctx.wickets} in ${ctx.overs} ov). ` +
        `No target or required run rate has been set yet.`
      );
    }
    if (ctx.runsRequired <= 0) {
      return `${ctx.battingTeamName} have already reached the target of ${ctx.target}!`;
    }
    return (
      `${ctx.battingTeamName} need ${ctx.runsRequired} run(s) from ${ctx.ballsRemaining} ball(s) ` +
      `(${ctx.oversRemaining} overs remaining) to reach the target of ${ctx.target}. ` +
      `Required run rate: ${ctx.requiredRunRate}, current run rate: ${ctx.currentRunRate}.`
    );
  }

  // Current run rate
  if (/(run rate|crr|scoring rate|rate)/.test(q)) {
    const extra = ctx.requiredRunRate !== null
      ? ` The required run rate is ${ctx.requiredRunRate}.`
      : '';
    return (
      `${ctx.battingTeamName}'s current run rate is ${ctx.currentRunRate} ` +
      `(${ctx.score}/${ctx.wickets} after ${ctx.overs} overs).${extra}`
    );
  }

  // Overs remaining / balls left
  if (/(overs? (left|remaining)|how many overs|balls? (left|remaining))/.test(q)) {
    return (
      `There are ${ctx.oversRemaining} overs (${ctx.ballsRemaining} legal balls) remaining in innings ${ctx.currentInnings} ` +
      `of this ${ctx.format} match (${ctx.overs} of ${ctx.totalOvers} overs bowled).`
    );
  }

  // Wickets fallen / remaining / losing another wicket
  if (/(another wicket|lose.*wicket|next wicket|what happens if.*wicket)/.test(q)) {
    const nextWickets = Math.min(10, ctx.wickets + 1);
    const leftAfter = Math.max(0, 10 - nextWickets);
    const impact = nextWickets >= 10
      ? 'they would be all out and the innings would end immediately.'
      : nextWickets >= 6
        ? `they would have only ${leftAfter} wickets left, putting significant pressure on the lower order.`
        : `they would move to ${ctx.score}/${nextWickets} with ${leftAfter} wickets in hand, likely slowing the scoring rate briefly while a new batter settles.`;
    return (
      `Based on the current state (${ctx.score}/${ctx.wickets} after ${ctx.overs} ov), if ${ctx.battingTeamName} lose another wicket, ${impact} ` +
      `Note: This is situational cricket analysis, not a guaranteed outcome.`
    );
  }

  if (/(how many wickets|wickets? (fallen|down|lost|left|remaining))/.test(q)) {
    return (
      `${ctx.battingTeamName} have lost ${ctx.wickets} wicket(s) and have ${ctx.wicketsRemaining} wicket(s) remaining ` +
      `(${ctx.score}/${ctx.wickets} in ${ctx.overs} overs).`
    );
  }

  // Leading run scorer
  if (/(leading|top|most|highest).*(run|scorer|batter|batsman)/.test(q)) {
    if (!ctx.topScorer) {
      return 'No individual batting statistics are available yet for this match.';
    }
    const sr = ctx.topScorer.balls > 0
      ? ((ctx.topScorer.runs / ctx.topScorer.balls) * 100).toFixed(1)
      : '0.0';
    return (
      `The leading run scorer so far is ${ctx.topScorer.name} with ${ctx.topScorer.runs} run(s) ` +
      `off ${ctx.topScorer.balls} ball(s) (${ctx.topScorer.fours} fours, ${ctx.topScorer.sixes} sixes, SR ${sr}).`
    );
  }

  // Most wickets / best bowler
  if (/(most wickets|top.*bowler|best.*bowler|leading.*wicket|which bowler)/.test(q)) {
    if (!ctx.topBowler || ctx.topBowler.wickets === 0) {
      const bowled = ctx.topBowler
        ? `Current figures show ${ctx.topBowler.name} has conceded ${ctx.topBowler.runsConceded} runs in ${formatOvers(ctx.topBowler.legalBalls)} overs.`
        : '';
      return `No bowler-credited wickets have fallen yet in the recorded deliveries. ${bowled}`.trim();
    }
    return (
      `${ctx.topBowler.name} leads the bowling with ${ctx.topBowler.wickets} wicket(s) ` +
      `for ${ctx.topBowler.runsConceded} run(s) in ${formatOvers(ctx.topBowler.legalBalls)} overs.`
    );
  }

  // Advantage / who is winning / prediction
  if (/(advantage|who.*winning|who.*win|prediction|probab|ahead|favou?rite)/.test(q)) {
    const p = ctx.prediction;
    const leader = p.teamAWinProb >= p.teamBWinProb ? p.teamA : p.teamB;
    const trailer = p.teamAWinProb >= p.teamBWinProb ? p.teamB : p.teamA;
    if (p.teamAWinProb === p.teamBWinProb) {
      return (
        `Model estimate (not guaranteed): It is currently evenly balanced at 50/50 between ${p.teamA.name} and ${p.teamB.name}. ` +
        `Fact: ${ctx.battingTeamName} are ${ctx.score}/${ctx.wickets} after ${ctx.overs} overs.`
      );
    }
    return (
      `Model estimate (not guaranteed): ${leader.name} currently hold the edge at ${leader.winProb.toFixed(1)}% vs ` +
      `${trailer.name} at ${trailer.winProb.toFixed(1)}%. Fact: ${ctx.battingTeamName} are ${ctx.score}/${ctx.wickets} in ${ctx.overs} ov (CRR ${ctx.currentRunRate}).`
    );
  }

  // Previous over summary
  if (/(previous over|last over|earlier over)/.test(q)) {
    if (!ctx.previousOverSummary) {
      return 'There is no completed previous over recorded yet in the current innings.';
    }
    const { over, runs, wickets, events } = ctx.previousOverSummary;
    return (
      `In over ${over + 1} (index ${over}), ${ctx.battingTeamName} scored ${runs} run(s) ` +
      `and lost ${wickets} wicket(s). Ball-by-ball: ${events.join(', ')}.`
    );
  }

  // Explicitly refuse unsupported / out-of-scope questions not present in stored match data
  if (
    /(weather|rain tomorrow|ticket|price|stadium capacity|umpire|coach|birthday|salary|world cup|ipl|yesterday|tomorrow|next match|stock|crypto|president|capital of|recipe)/.test(
      q
    )
  ) {
    return (
      'That information is not available in the stored match data. ' +
      'I can only answer questions about this match’s live score, players, overs, wickets, run rates, and win probability.'
    );
  }

  // Default match situation / performance summary
  const chasePart = ctx.target !== null
    ? ` They are chasing ${ctx.target} and need ${ctx.runsRequired} more from ${ctx.ballsRemaining} balls (RRR ${ctx.requiredRunRate}).`
    : '';
  return (
    `${ctx.battingTeamName} are ${ctx.score}/${ctx.wickets} after ${ctx.overs} overs against ${ctx.bowlingTeamName} ` +
    `(CRR ${ctx.currentRunRate}, ${ctx.oversRemaining} overs remaining).${chasePart} ` +
    `Model estimate: ${ctx.prediction.teamA.shortName} ${ctx.prediction.teamAWinProb.toFixed(1)}% / ${ctx.prediction.teamB.shortName} ${ctx.prediction.teamBWinProb.toFixed(1)}%.`
  );
}

/**
 * Answers a natural-language question about the ongoing match using the existing LLM provider.
 * Sanitizes conversation history and safely falls back to the deterministic factual engine
 * when LLM_API_KEY is unset or the provider errors/times out.
 */
export async function answerMatchQuestion({
  question,
  matchContext,
  history = [],
  options = {},
}) {
  const enabled = options.enabled ?? env.LLM_ASK_ENABLED;

  const sanitizedHistory = Array.isArray(history)
    ? history
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
        .slice(-6)
        .map((h) => ({
          role: h.role,
          content: h.content.trim().slice(0, 500),
        }))
    : [];

  const contextBlock = [
    `MATCH: ${matchContext.title} (${matchContext.format}) | Status: ${matchContext.status} | Venue: ${matchContext.venue}`,
    `INNINGS: ${matchContext.currentInnings} | Batting: ${matchContext.battingTeamName} | Bowling: ${matchContext.bowlingTeamName}`,
    `SCORE: ${matchContext.score}/${matchContext.wickets} in ${matchContext.overs} overs (${matchContext.oversRemaining} overs / ${matchContext.ballsRemaining} balls left)`,
    `CURRENT RUN RATE: ${matchContext.currentRunRate}`,
    matchContext.target !== null
      ? `TARGET: ${matchContext.target} | RUNS NEEDED: ${matchContext.runsRequired} | REQUIRED RUN RATE: ${matchContext.requiredRunRate}`
      : 'TARGET: Not set yet (batting first)',
    `CURRENT CREASE: Striker=${matchContext.striker || 'Unavailable'}, Non-striker=${matchContext.nonStriker || 'Unavailable'}, Bowler=${matchContext.currentBowler || 'Unavailable'}`,
    `TOP BATTERS: ${
      matchContext.battingLeaders.length > 0
        ? matchContext.battingLeaders.map((b) => `${b.name} ${b.runs}(${b.balls})`).join(', ')
        : 'None recorded'
    }`,
    `TOP BOWLERS: ${
      matchContext.bowlingLeaders.length > 0
        ? matchContext.bowlingLeaders.map((b) => `${b.name} ${b.wickets}/${b.runsConceded} (${formatOvers(b.legalBalls)} ov)`).join(', ')
        : 'None recorded'
    }`,
    `RECENT BALLS: ${matchContext.recentDeliveries.length > 0 ? matchContext.recentDeliveries.join(' | ') : 'None yet'}`,
    `MODEL WIN PROBABILITY (ESTIMATE, NOT FACT): ${matchContext.prediction.teamA.shortName} ${matchContext.prediction.teamAWinProb.toFixed(1)}% vs ${matchContext.prediction.teamB.shortName} ${matchContext.prediction.teamBWinProb.toFixed(1)}%`,
  ].join('\n');

  const result = await callChatCompletion({
    messages: [
      {
        role: 'system',
        content:
          'You are "Ask the Match", the factual AI cricket assistant for Krikbuzz Live.\n' +
          'RULES:\n' +
          '1. Answer strictly using the provided LIVE MATCH CONTEXT.\n' +
          '2. NEVER invent scores, wickets, player statistics, venues, or events.\n' +
          '3. If requested information is missing or unavailable, state that clearly.\n' +
          '4. Clearly distinguish actual match facts from model predictions/estimates.\n' +
          '5. Keep answers concise, clear, and helpful for cricket fans (2-4 sentences).',
      },
      {
        role: 'system',
        content: `LIVE MATCH CONTEXT:\n${contextBlock}`,
      },
      ...sanitizedHistory,
      { role: 'user', content: question },
    ],
    temperature: 0.3,
    maxTokens: 240,
    timeoutMs: options.timeoutMs,
    enabled,
    feature: 'ask',
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    model: options.model,
    fetchFn: options.fetchFn,
    client: options.client,
  });

  if (!result.ok) {
    return {
      answer: buildFallbackMatchAnswer(question, matchContext),
      source: 'fallback',
    };
  }

  const cleaned = result.content.slice(0, 1200);
  if (!cleaned) {
    return {
      answer: buildFallbackMatchAnswer(question, matchContext),
      source: 'fallback',
    };
  }

  return { answer: cleaned, source: 'ai' };
}
