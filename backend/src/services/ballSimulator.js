import { EventEmitter } from 'node:events';
import User from '../models/User.js';
import Match from '../models/Match.js';
import Ball from '../models/Ball.js';
import { getNextBallSequence, syncBallSequence } from '../models/Counter.js';
import { calculateScore } from './scoreCalculator.js';
import { evaluateMatchState } from './matchState.js';
import { env } from '../config/env.js';

export const DEMO_MATCH_ID = 'demo';

/**
 * Modular probability table for simulated cricket deliveries.
 * Weights must sum to 1.0 (or any positive total — normalized automatically).
 */
export const DEFAULT_OUTCOME_WEIGHTS = [
  { key: 'dot', weight: 0.28 },
  { key: 'single', weight: 0.28 },
  { key: 'double', weight: 0.1 },
  { key: 'triple', weight: 0.02 },
  { key: 'four', weight: 0.11 },
  { key: 'six', weight: 0.06 },
  { key: 'wicket', weight: 0.05 },
  { key: 'wide', weight: 0.04 },
  { key: 'no-ball', weight: 0.02 },
  { key: 'bye', weight: 0.02 },
  { key: 'leg-bye', weight: 0.02 },
];

/**
 * Built-in probability presets for different match phases or styles.
 * Each entry represents the relative weight for that outcome.
 */
export const OUTCOME_WEIGHT_PRESETS = {
  balanced: DEFAULT_OUTCOME_WEIGHTS,
  'high-scoring': [
    { key: 'dot', weight: 0.18 },
    { key: 'single', weight: 0.25 },
    { key: 'double', weight: 0.12 },
    { key: 'triple', weight: 0.02 },
    { key: 'four', weight: 0.18 },
    { key: 'six', weight: 0.12 },
    { key: 'wicket', weight: 0.04 },
    { key: 'wide', weight: 0.04 },
    { key: 'no-ball', weight: 0.02 },
    { key: 'bye', weight: 0.01 },
    { key: 'leg-bye', weight: 0.02 },
  ],
  'bowling-friendly': [
    { key: 'dot', weight: 0.4 },
    { key: 'single', weight: 0.24 },
    { key: 'double', weight: 0.07 },
    { key: 'triple', weight: 0.01 },
    { key: 'four', weight: 0.06 },
    { key: 'six', weight: 0.02 },
    { key: 'wicket', weight: 0.1 },
    { key: 'wide', weight: 0.04 },
    { key: 'no-ball', weight: 0.02 },
    { key: 'bye', weight: 0.02 },
    { key: 'leg-bye', weight: 0.02 },
  ],
};

const VALID_OUTCOME_KEYS = new Set(DEFAULT_OUTCOME_WEIGHTS.map((item) => item.key));

/**
 * Validates and normalizes a probability weight table.
 * Accepts either an array of `{ key, weight }` or a plain object `{ dot: 0.3, ... }`.
 *
 * @param {Array<{key: string, weight: number}> | Record<string, number>} input
 * @returns {Array<{key: string, weight: number}>} Normalized weights summing to 1.0
 */
export function normalizeOutcomeWeights(input) {
  const entries = Array.isArray(input)
    ? input
    : input && typeof input === 'object'
      ? Object.entries(input).map(([key, weight]) => ({ key, weight }))
      : null;

  if (!entries || entries.length === 0) {
    throw new Error('Outcome weights must be a non-empty array or object.');
  }

  let total = 0;
  for (const item of entries) {
    if (!item || !VALID_OUTCOME_KEYS.has(item.key)) {
      throw new Error(`Invalid outcome key: "${item?.key}".`);
    }
    if (typeof item.weight !== 'number' || !Number.isFinite(item.weight) || item.weight < 0) {
      throw new Error(`Invalid weight for outcome "${item.key}": must be a finite number >= 0.`);
    }
    total += item.weight;
  }

  if (total <= 0) {
    throw new Error('Outcome weights must have a total weight greater than 0.');
  }

  return entries
    .filter((item) => item.weight > 0)
    .map((item) => ({ key: item.key, weight: item.weight / total }));
}

/**
 * Loads simulator weights from an optional JSON environment variable or preset name.
 */
export function resolveConfiguredOutcomeWeights(rawValue = process.env.SIMULATOR_OUTCOME_WEIGHTS) {
  if (!rawValue || typeof rawValue !== 'string' || !rawValue.trim()) {
    return normalizeOutcomeWeights(DEFAULT_OUTCOME_WEIGHTS);
  }

  const trimmed = rawValue.trim();
  if (OUTCOME_WEIGHT_PRESETS[trimmed]) {
    return normalizeOutcomeWeights(OUTCOME_WEIGHT_PRESETS[trimmed]);
  }

  const parsed = JSON.parse(trimmed);
  return normalizeOutcomeWeights(parsed);
}

const WICKET_TYPES = ['bowled', 'caught', 'lbw', 'run-out', 'stumped'];

const TEAM_A_BATTERS = [
  'Rohit Sharma',
  'Yashasvi Jaiswal',
  'Virat Kohli',
  'Suryakumar Yadav',
  'KL Rahul',
  'Hardik Pandya',
  'Ravindra Jadeja',
  'Axar Patel',
  'Kuldeep Yadav',
  'Jasprit Bumrah',
  'Arshdeep Singh',
];

const TEAM_B_BATTERS = [
  'Travis Head',
  'Mitchell Marsh',
  'Steven Smith',
  'Glenn Maxwell',
  'Josh Inglis',
  'Marcus Stoinis',
  'Tim David',
  'Pat Cummins',
  'Mitchell Starc',
  'Adam Zampa',
  'Josh Hazlewood',
];

const TEAM_B_BOWLERS = [
  'Mitchell Starc',
  'Pat Cummins',
  'Josh Hazlewood',
  'Adam Zampa',
  'Marcus Stoinis',
  'Glenn Maxwell',
];

const TEAM_A_BOWLERS = [
  'Jasprit Bumrah',
  'Arshdeep Singh',
  'Hardik Pandya',
  'Kuldeep Yadav',
  'Ravindra Jadeja',
  'Axar Patel',
];

const COMMENTARY = {
  dot: [
    (s, b) => `Good length from ${b}, ${s} defends solidly back down the pitch. No run.`,
    (s, b) => `Beaten outside off! ${b} hits the hard length and ${s} plays and misses.`,
    (s, b) => `Pushed gently to mid-off by ${s}, straight to the fielder.`,
  ],
  single: [
    (s, b) => `${s} works it into the gap at mid-wicket for a quick single.`,
    (s, b) => `Guided down to third man off ${b}, easy single taken.`,
    (s, b) => `Tapped towards cover and ${s} rotates the strike nicely.`,
  ],
  double: [
    (s, b) => `Driven through the covers by ${s}, excellent running brings two.`,
    (s, b) => `Flicked off the pads into deep square leg, comfortable brace for ${s}.`,
  ],
  triple: [
    (s, b) => `Timed cleanly between extra cover and long-off! They push hard and take three.`,
  ],
  four: [
    (s, b) => `FOUR! Cracking cover drive by ${s} — raced across the turf to the boundary!`,
    (s, b) => `FOUR! Short from ${b} and ${s} pulls it sharply behind square!`,
    (s, b) => `FOUR! Elegant loft over mid-off by ${s}, one bounce into the rope.`,
  ],
  six: [
    (s, b) => `SIX! ${s} launches ${b} high over long-on — massive hit into the stands!`,
    (s, b) => `SIX! Clean strike! Slog-swept deep into the crowd by ${s}!`,
  ],
  wicket: [
    (s, b, w) => `WICKET! ${w.toUpperCase()}! ${b} breaks through and ${s} has to walk back!`,
    (s, b, w) => `OUT! Huge moment! ${s} dismissed (${w}) off ${b}!`,
  ],
  wide: [
    (s, b) => `Wide ball! ${b} sprays it down the leg side. Extra run added.`,
    (s, b) => `Called wide outside off stump by the umpire. ${b} has to reload.`,
  ],
  'no-ball': [
    (s, b) => `NO-BALL! ${b} oversteps the popping crease. Free hit coming up!`,
  ],
  bye: [
    (s, b) => `Missed by ${s} and the keeper! They sneak through for a bye.`,
  ],
  'leg-bye': [
    (s, b) => `Off the thigh pad of ${s} towards fine leg — signalled a leg-bye.`,
  ],
};

function pickRandom(items) {
  return items[Math.floor(Math.random() * items.length)];
}

/**
 * Selects a cricket outcome using a weighted probability table.
 */
export function selectOutcome(weights = DEFAULT_OUTCOME_WEIGHTS, randomFn = Math.random) {
  const totalWeight = weights.reduce((sum, item) => sum + item.weight, 0);
  let r = randomFn() * totalWeight;

  for (const item of weights) {
    r -= item.weight;
    if (r <= 0) {
      return item.key;
    }
  }
  return weights[0].key;
}

/**
 * Converts an outcome key into a realistic, rule-compliant cricket delivery payload.
 */
export function buildDeliveryOutcome(outcomeKey, striker, bowler) {
  switch (outcomeKey) {
    case 'dot':
      return {
        batterRuns: 0,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.dot)(striker, bowler),
      };
    case 'single':
      return {
        batterRuns: 1,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.single)(striker, bowler),
      };
    case 'double':
      return {
        batterRuns: 2,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.double)(striker, bowler),
      };
    case 'triple':
      return {
        batterRuns: 3,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.triple)(striker, bowler),
      };
    case 'four':
      return {
        batterRuns: 4,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.four)(striker, bowler),
      };
    case 'six':
      return {
        batterRuns: 6,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.six)(striker, bowler),
      };
    case 'wicket': {
      const wicketType = pickRandom(WICKET_TYPES);
      return {
        batterRuns: 0,
        extraRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: true,
        wicketType,
        commentary: pickRandom(COMMENTARY.wicket)(striker, bowler, wicketType),
      };
    }
    case 'wide':
      return {
        batterRuns: 0,
        extraRuns: 1,
        extraType: 'wide',
        isLegal: false,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.wide)(striker, bowler),
      };
    case 'no-ball': {
      // On a no-ball, batter may also score 0, 1, 2, or 4 runs off the bat occasionally
      const bonusBatterRuns = pickRandom([0, 0, 0, 1, 4]);
      return {
        batterRuns: bonusBatterRuns,
        extraRuns: 1,
        extraType: 'no-ball',
        isLegal: false,
        isWicket: false,
        wicketType: 'none',
        commentary:
          bonusBatterRuns > 0
            ? `${pickRandom(COMMENTARY['no-ball'])(striker, bowler)} ${striker} hits ${bonusBatterRuns} off the bat.`
            : pickRandom(COMMENTARY['no-ball'])(striker, bowler),
      };
    }
    case 'bye': {
      const byeRuns = pickRandom([1, 1, 2, 4]);
      return {
        batterRuns: 0,
        extraRuns: byeRuns,
        extraType: 'bye',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY.bye)(striker, bowler),
      };
    }
    case 'leg-bye': {
      const legByeRuns = pickRandom([1, 1, 2]);
      return {
        batterRuns: 0,
        extraRuns: legByeRuns,
        extraType: 'leg-bye',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: pickRandom(COMMENTARY['leg-bye'])(striker, bowler),
      };
    }
    default:
      return buildDeliveryOutcome('dot', striker, bowler);
  }
}

/**
 * Ensures a system admin user exists (only used to satisfy Match.createdBy)
 * and ensures the persistent "demo" match document exists in MongoDB.
 */
export async function ensureDemoMatch() {
  let demoMatch = await Match.findOne({ slug: DEMO_MATCH_ID });
  if (demoMatch) {
    return demoMatch;
  }

  let systemAdmin = await User.findOne({ email: 'system@krikbuzz.live' });
  if (!systemAdmin) {
    systemAdmin = await User.create({
      name: 'Krikbuzz Simulator',
      email: 'system@krikbuzz.live',
      password: 'SystemSimulator_NotForLogin_2026!',
      role: 'admin',
    });
  }

  demoMatch = await Match.create({
    slug: DEMO_MATCH_ID,
    title: 'IND vs AUS - Live Demo T20I',
    format: 'T20',
    status: 'live',
    teamA: { name: 'India', shortName: 'IND', score: 0, wickets: 0, overs: 0 },
    teamB: { name: 'Australia', shortName: 'AUS', score: 0, wickets: 0, overs: 0 },
    venue: 'Wankhede Stadium, Mumbai',
    startTime: new Date(),
    toss: { winner: 'India', decision: 'bat' },
    currentInnings: 1,
    createdBy: systemAdmin._id,
  });

  return demoMatch;
}

/**
 * Formats a persisted Mongoose Ball document into the clean JSON shape
 * sent over REST and WebSocket.
 */
export function serializeBall(ballDoc) {
  const b = ballDoc.toObject ? ballDoc.toObject() : ballDoc;
  return {
    id: String(b._id),
    matchId: b.matchId,
    innings: b.innings,
    seq: b.seq,
    over: b.over,
    ballNumber: b.ballNumber,
    ballInOver: b.ballInOver,
    striker: b.striker,
    nonStriker: b.nonStriker || '',
    bowler: b.bowler,
    batterRuns: b.batterRuns ?? b.runs ?? 0,
    extraRuns: b.extraRuns ?? b.extras?.runs ?? 0,
    totalRuns: b.totalRuns ?? (b.batterRuns ?? b.runs ?? 0) + (b.extraRuns ?? b.extras?.runs ?? 0),
    extraType: b.extraType ?? b.extras?.type ?? 'none',
    isLegal: b.isLegal ?? ((b.extraType ?? b.extras?.type ?? 'none') !== 'wide' && (b.extraType ?? b.extras?.type ?? 'none') !== 'no-ball'),
    isWicket: Boolean(b.isWicket),
    wicketType: b.wicketType || 'none',
    commentary: b.commentary,
    aiCommentary: b.aiCommentary || '',
    commentarySource: b.commentarySource || 'simulator',
    commentaryGeneratedAt: b.commentaryGeneratedAt || null,
    totalScoreAfterBall: b.totalScoreAfterBall,
    wicketsAfterBall: b.wicketsAfterBall,
    timestamp: b.timestamp || b.createdAt,
  };
}

/**
 * Independent, modular cricket ball simulator.
 * Emits `'ball'` events ONLY after a delivery is persisted to MongoDB.
 */
export class BallSimulator extends EventEmitter {
  constructor(options = {}) {
    super();
    this.matchId = options.matchId || DEMO_MATCH_ID;
    this.intervalMs = options.intervalMs || 3000;
    this.maxOversPerInnings = options.maxOversPerInnings || 20;
    this.autoCycle = Boolean(options.autoCycle);
    this.cycleCooldownMs = Math.max(500, Number(options.cycleCooldownMs) || 10_000);
    this.outcomeWeights = options.outcomeWeights
      ? normalizeOutcomeWeights(options.outcomeWeights)
      : resolveConfiguredOutcomeWeights();

    this.timer = null;
    this.cycleTimer = null;
    this.isRunning = false;
    this.isTicking = false;
    this.matchDoc = null;
  }

  /**
   * Updates the simulator's probability distribution at runtime.
   * Accepts a preset name (`"balanced"`, `"high-scoring"`, `"bowling-friendly"`),
   * a plain `{ outcome: weight }` map, or an array of `{ key, weight }`.
   */
  setOutcomeWeights(weightsOrPreset) {
    if (typeof weightsOrPreset === 'string') {
      const preset = OUTCOME_WEIGHT_PRESETS[weightsOrPreset];
      if (!preset) {
        throw new Error(`Unknown outcome weight preset: "${weightsOrPreset}".`);
      }
      this.outcomeWeights = normalizeOutcomeWeights(preset);
      return this.outcomeWeights;
    }

    this.outcomeWeights = normalizeOutcomeWeights(weightsOrPreset);
    return this.outcomeWeights;
  }

  /**
   * Returns a read-only snapshot of the active normalized probability distribution.
   */
  getOutcomeWeights() {
    return this.outcomeWeights.map((item) => ({ ...item }));
  }

  /**
   * Loads/seeds the match and syncs the atomic sequence counter with MongoDB.
   */
  async initialize() {
    this.matchDoc = await ensureDemoMatch();

    const latestBall = await Ball.findOne({ matchId: this.matchId })
      .sort({ seq: -1 })
      .select('seq')
      .lean();

    if (latestBall?.seq) {
      await syncBallSequence(this.matchId, latestBall.seq);
    }

    return this.matchDoc;
  }

  /**
   * Starts the continuous simulation loop once.
   */
  async start() {
    if (this.isRunning) {
      return;
    }

    await this.initialize();

    // Never restart simulation on an already completed match unless autoCycle is enabled
    const cycleStartSeq = Number(this.matchDoc.cycleStartSeq || 0);
    const existingBalls = await Ball.find({
      matchId: this.matchId,
      seq: { $gt: cycleStartSeq },
    })
      .sort({ seq: 1 })
      .lean();
    const initialState = evaluateMatchState(this.matchDoc, existingBalls, {
      maxOversPerInnings: this.maxOversPerInnings,
    });
    if (initialState.isMatchComplete || this.matchDoc.status === 'completed') {
      if (this.autoCycle) {
        await this.startNextDemoCycle();
      } else {
        if (
          this.matchDoc.status !== 'completed' ||
          (initialState.resultSummary && this.matchDoc.resultSummary !== initialState.resultSummary)
        ) {
          this.matchDoc = await Match.findByIdAndUpdate(
            this.matchDoc._id,
            {
              $set: {
                status: 'completed',
                currentInnings: initialState.currentInnings,
                resultSummary: initialState.resultSummary,
              },
            },
            { returnDocument: 'after' }
          );
        }
        console.log(
          `[BallSimulator] Match "${this.matchId}" is already completed (${initialState.resultSummary || this.matchDoc.resultSummary}). Simulator remains stopped.`
        );
        return;
      }
    }

    this.isRunning = true;

    // Schedule recurring ticks safely without overlapping async executions
    const scheduleNext = () => {
      if (!this.isRunning) return;
      this.timer = setTimeout(async () => {
        try {
          await this.generateAndPersistBall();
        } catch (error) {
          // Never silently terminate the simulator on transient errors
          console.error(`[BallSimulator:${this.matchId}] Delivery error:`, error.message);
        } finally {
          scheduleNext();
        }
      }, this.intervalMs);
      if (typeof this.timer.unref === 'function') {
        this.timer.unref();
      }
    };

    console.log(
      `[BallSimulator] Started for match "${this.matchId}" (interval: ${this.intervalMs}ms)`
    );
    scheduleNext();
  }

  /**
   * Stops the simulation loop cleanly.
   */
  stop() {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.cycleTimer) {
      clearTimeout(this.cycleTimer);
      this.cycleTimer = null;
    }
    console.log(`[BallSimulator] Stopped for match "${this.matchId}"`);
  }

  /**
   * Starts a fresh demo match cycle while preserving ALL historical Ball documents
   * and keeping the monotonic sequence Counter strictly increasing.
   */
  async startNextDemoCycle() {
    if (!this.matchDoc) {
      this.matchDoc = await ensureDemoMatch();
    }
    const latestBall = await Ball.findOne({ matchId: this.matchId })
      .sort({ seq: -1 })
      .select('seq')
      .lean();
    const nextStartSeq = Number(latestBall?.seq || 0);
    const nextCycle = Number(this.matchDoc.demoCycle || 1) + 1;

    this.matchDoc = await Match.findByIdAndUpdate(
      this.matchDoc._id,
      {
        $set: {
          status: 'live',
          currentInnings: 1,
          resultSummary: '',
          demoCycle: nextCycle,
          cycleStartSeq: nextStartSeq,
          'teamA.score': 0,
          'teamA.wickets': 0,
          'teamA.overs': 0,
          'teamB.score': 0,
          'teamB.wickets': 0,
          'teamB.overs': 0,
          startTime: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    console.log(
      `[BallSimulator] Started demo cycle #${nextCycle} for "${this.matchId}" (cycleStartSeq=${nextStartSeq})`
    );
    this.emit('demo_cycle_started', {
      matchId: this.matchId,
      demoCycle: nextCycle,
      cycleStartSeq: nextStartSeq,
      matchStatus: 'live',
    });
  }

  /**
   * Computes current innings state directly from MongoDB using the single
   * match-state evaluator so restarts and chases never produce invalid states.
   */
  async getCurrentInningsState() {
    if (!this.matchDoc) {
      this.matchDoc = await ensureDemoMatch();
    }

    const cycleStartSeq = Number(this.matchDoc.cycleStartSeq || 0);
    const allMatchBalls = await Ball.find({
      matchId: this.matchId,
      seq: { $gt: cycleStartSeq },
    })
      .sort({ seq: 1 })
      .lean();

    const evaluated = evaluateMatchState(this.matchDoc, allMatchBalls, {
      maxOversPerInnings: this.maxOversPerInnings,
    });

    if (evaluated.isMatchComplete || this.matchDoc.status === 'completed') {
      return {
        isMatchComplete: true,
        matchState: evaluated,
        allMatchBalls,
      };
    }

    let innings = evaluated.currentInnings;
    let inningsBalls = allMatchBalls.filter((b) => b.innings === innings);
    let score = evaluated.battingScore;

    // Transition cleanly from innings 1 -> innings 2 when innings 1 ends
    if (innings === 1 && evaluated.isInningsComplete) {
      innings = 2;
      inningsBalls = [];
      score = calculateScore([]);
    }

    const over = Math.floor(score.legalBalls / 6);
    const ballsInCurrentOver = inningsBalls.filter((b) => b.over === over);
    const lastBallNumberInOver = ballsInCurrentOver.reduce(
      (max, b) => Math.max(max, b.ballNumber || 0),
      0
    );
    const nextBallNumber = lastBallNumberInOver + 1;

    const batters = innings % 2 === 1 ? TEAM_A_BATTERS : TEAM_B_BATTERS;
    const bowlers = innings % 2 === 1 ? TEAM_B_BOWLERS : TEAM_A_BOWLERS;

    const striker = batters[Math.min(score.wickets, batters.length - 1)];
    const nonStriker = batters[Math.min(score.wickets + 1, batters.length - 1)];
    const bowler = bowlers[over % bowlers.length];

    return {
      isMatchComplete: false,
      allMatchBalls,
      innings,
      over,
      nextBallNumber,
      legalBalls: score.legalBalls,
      currentRuns: score.totalRuns,
      currentWickets: score.wickets,
      striker,
      nonStriker,
      bowler,
    };
  }

  /**
   * Generates a single cricket delivery, persists it to MongoDB with an atomic seq,
   * updates the Match snapshot, checks chase/match completion immediately,
   * and emits `'ball'` (plus `'match_completed'` when finished) ONLY after persistence succeeds.
   */
  async generateAndPersistBall(forcedOutcomeKey = null) {
    if (this.isTicking) {
      return null;
    }
    this.isTicking = true;

    try {
      const state = await this.getCurrentInningsState();
      if (state.isMatchComplete) {
        this.stop();
        return null;
      }

      const outcomeKey = forcedOutcomeKey || selectOutcome(this.outcomeWeights);
      const outcome = buildDeliveryOutcome(outcomeKey, state.striker, state.bowler);

      const totalRuns = outcome.batterRuns + outcome.extraRuns;
      const newTotalScore = state.currentRuns + totalRuns;
      const newWickets = Math.min(10, state.currentWickets + (outcome.isWicket ? 1 : 0));

      // For legal deliveries, ballInOver is 1..6; for wides/no-balls, keep the current legal count in the over (0..5)
      const legalBallsInOver = state.legalBalls % 6;
      const ballInOver = outcome.isLegal ? legalBallsInOver + 1 : legalBallsInOver;

      const seq = await getNextBallSequence(this.matchId);
      const now = new Date();

      const ballDoc = await Ball.create({
        match: this.matchDoc._id,
        matchId: this.matchId,
        seq,
        cycle: Number(this.matchDoc.demoCycle || 1),
        innings: state.innings,
        over: state.over,
        ballNumber: state.nextBallNumber,
        ballInOver,
        striker: state.striker,
        nonStriker: state.nonStriker,
        bowler: state.bowler,
        runs: outcome.batterRuns,
        batterRuns: outcome.batterRuns,
        extraRuns: outcome.extraRuns,
        totalRuns,
        extraType: outcome.extraType,
        isLegal: outcome.isLegal,
        extras: {
          type: outcome.extraType,
          runs: outcome.extraRuns,
        },
        isWicket: outcome.isWicket,
        wicketType: outcome.wicketType,
        commentary: outcome.commentary,
        totalScoreAfterBall: newTotalScore,
        wicketsAfterBall: newWickets,
        timestamp: now,
      });

      const ballObj = ballDoc.toObject ? ballDoc.toObject() : ballDoc;
      const postState = evaluateMatchState(
        this.matchDoc,
        [...state.allMatchBalls, ballObj],
        { maxOversPerInnings: this.maxOversPerInnings }
      );

      // Update Match snapshot so GET /api/matches reflects live or completed state immediately
      const newLegalBalls = state.legalBalls + (outcome.isLegal ? 1 : 0);
      const newOversNumber = Number(`${Math.floor(newLegalBalls / 6)}.${newLegalBalls % 6}`);
      const battingTeamKey = state.innings % 2 === 1 ? 'teamA' : 'teamB';
      const nextStatus = postState.isMatchComplete ? 'completed' : 'live';

      const matchUpdate = {
        status: nextStatus,
        currentInnings: state.innings,
        [`${battingTeamKey}.score`]: newTotalScore,
        [`${battingTeamKey}.wickets`]: newWickets,
        [`${battingTeamKey}.overs`]: newOversNumber,
      };
      if (postState.isMatchComplete) {
        matchUpdate.resultSummary = postState.resultSummary;
      }

      this.matchDoc = await Match.findByIdAndUpdate(
        this.matchDoc._id,
        { $set: matchUpdate },
        { returnDocument: 'after' }
      );

      const serialized = serializeBall(ballDoc);

      // Emit ONLY after successful MongoDB persistence
      this.emit('ball', serialized);

      if (postState.isMatchComplete) {
        console.log(
          `[BallSimulator] Match "${this.matchId}" completed: ${postState.resultSummary}`
        );
        this.emit('match_completed', {
          matchId: this.matchId,
          matchStatus: 'completed',
          isMatchComplete: true,
          winnerTeam: postState.winnerTeam,
          winnerName: postState.winnerName,
          resultSummary: postState.resultSummary,
          target: postState.target,
          runsRemaining: postState.runsRemaining,
          score: newTotalScore,
          wickets: newWickets,
          wicketsRemaining: postState.wicketsRemaining,
          overs: postState.overs,
          lastSeq: seq,
        });

        if (this.autoCycle) {
          if (this.cycleTimer) clearTimeout(this.cycleTimer);
          this.cycleTimer = setTimeout(async () => {
            try {
              await this.startNextDemoCycle();
            } catch (err) {
              console.error(`[BallSimulator:${this.matchId}] Auto-cycle error:`, err.message);
            }
          }, this.cycleCooldownMs);
          if (typeof this.cycleTimer.unref === 'function') {
            this.cycleTimer.unref();
          }
        } else {
          this.stop();
        }
      }

      return serialized;
    } finally {
      this.isTicking = false;
    }
  }
}

export const ballSimulator = new BallSimulator({
  matchId: DEMO_MATCH_ID,
  intervalMs: Math.max(500, Number(process.env.SIMULATOR_INTERVAL_MS) || 3000),
  autoCycle: env.DEMO_AUTO_CYCLE,
  cycleCooldownMs: env.DEMO_CYCLE_COOLDOWN_MS,
});
