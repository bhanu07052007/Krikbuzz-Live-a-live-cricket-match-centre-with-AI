import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import request from 'supertest';
import WebSocket from 'ws';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_jwt_secret_for_krikbuzz_live_day2_unit_tests';
process.env.JWT_EXPIRES_IN = '1h';

import app from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import User from '../src/models/User.js';
import Match from '../src/models/Match.js';
import Ball from '../src/models/Ball.js';
import Counter, { getNextBallSequence } from '../src/models/Counter.js';
import {
  formatOvers,
  calculateRunRate,
  calculateScore,
} from '../src/services/scoreCalculator.js';
import {
  BallSimulator,
  ensureDemoMatch,
  DEMO_MATCH_ID,
  normalizeOutcomeWeights,
  selectOutcome,
} from '../src/services/ballSimulator.js';
import { attachWebSocketServer } from '../src/services/wsServer.js';

let mongoServer;
let httpServer;
let wsManager;
let testSimulator;
let baseWsUrl;

function openWs(path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${baseWsUrl}${path}`);
    const messages = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()));
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

function waitForMessages(messages, count, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (messages.length >= count) return resolve(messages.slice(0, count));
      if (Date.now() - started > timeoutMs) {
        return reject(
          new Error(`Timed out waiting for ${count} messages (got ${messages.length})`)
        );
      }
      setTimeout(check, 25);
    };
    check();
  });
}

function waitForClose(ws, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for close')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

describe('Krikbuzz Live - Day 2 Real-Time Engine & WebSocket Suite', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri());

    testSimulator = new BallSimulator({
      matchId: DEMO_MATCH_ID,
      intervalMs: 600,
    });

    httpServer = http.createServer(app);
    wsManager = attachWebSocketServer(httpServer, testSimulator);

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    baseWsUrl = `ws://127.0.0.1:${port}`;
  });

  beforeEach(async () => {
    testSimulator.stop();
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Counter.deleteMany({}),
    ]);
    await testSimulator.initialize();
  });

  after(async () => {
    testSimulator.stop();
    if (wsManager) await wsManager.close();
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
    await disconnectDB();
    if (mongoServer) await mongoServer.stop();
  });

  describe('Score Calculation Engine', () => {
    it('formats legal ball counts into cricket overs accurately', () => {
      assert.equal(formatOvers(0), '0.0');
      assert.equal(formatOvers(5), '0.5');
      assert.equal(formatOvers(6), '1.0');
      assert.equal(formatOvers(8), '1.2');
      assert.equal(formatOvers(14), '2.2');
    });

    it('calculates run rate accurately and handles zero legal balls', () => {
      assert.equal(calculateRunRate(10, 0), 0);
      assert.equal(calculateRunRate(0, 6), 0);
      assert.equal(calculateRunRate(12, 6), 12);
      assert.equal(calculateRunRate(15, 12), 7.5);
    });

    it('computes runs, wickets, legal balls, overs, and run rate from mixed deliveries', () => {
      const sampleBalls = [
        { innings: 1, seq: 1, batterRuns: 4, extraRuns: 0, totalRuns: 4, extraType: 'none', isLegal: true, isWicket: false },
        { innings: 1, seq: 2, batterRuns: 0, extraRuns: 1, totalRuns: 1, extraType: 'wide', isLegal: false, isWicket: false },
        { innings: 1, seq: 3, batterRuns: 1, extraRuns: 1, totalRuns: 2, extraType: 'no-ball', isLegal: false, isWicket: false },
        { innings: 1, seq: 4, batterRuns: 0, extraRuns: 0, totalRuns: 0, extraType: 'none', isLegal: true, isWicket: true },
        { innings: 1, seq: 5, batterRuns: 0, extraRuns: 2, totalRuns: 2, extraType: 'leg-bye', isLegal: true, isWicket: false },
        { innings: 1, seq: 6, batterRuns: 6, extraRuns: 0, totalRuns: 6, extraType: 'none', isLegal: true, isWicket: false },
      ];

      const score = calculateScore(sampleBalls, 1);
      assert.equal(score.totalRuns, 15);
      assert.equal(score.batterRuns, 11);
      assert.equal(score.extraRuns, 4);
      assert.equal(score.wickets, 1);
      assert.equal(score.legalBalls, 4);
      assert.equal(score.overs, '0.4');
      assert.equal(score.runRate, 22.5);
      assert.equal(score.totalDeliveries, 6);
      assert.equal(score.lastSeq, 6);
    });
  });

  describe('Atomic Sequence Allocation & Ball Constraints', () => {
    it('allocates unique, strictly increasing sequences under concurrency', async () => {
      const seqs = await Promise.all(
        Array.from({ length: 20 }, () => getNextBallSequence('demo'))
      );
      const sorted = [...seqs].sort((a, b) => a - b);
      assert.deepEqual(
        sorted,
        Array.from({ length: 20 }, (_, i) => i + 1)
      );
    });

    it('rejects duplicate (matchId, seq) pairs via unique index', async () => {
      const match = await ensureDemoMatch();
      await Ball.create({
        match: match._id,
        matchId: 'demo',
        seq: 1,
        innings: 1,
        over: 0,
        ballNumber: 1,
        ballInOver: 1,
        striker: 'A',
        bowler: 'B',
        runs: 1,
        batterRuns: 1,
        extraRuns: 0,
        totalRuns: 1,
        isLegal: true,
        commentary: 'First ball',
        totalScoreAfterBall: 1,
        wicketsAfterBall: 0,
      });

      await assert.rejects(
        () =>
          Ball.create({
            match: match._id,
            matchId: 'demo',
            seq: 1,
            innings: 1,
            over: 0,
            ballNumber: 2,
            ballInOver: 2,
            striker: 'A',
            bowler: 'B',
            runs: 0,
            batterRuns: 0,
            extraRuns: 0,
            totalRuns: 0,
            isLegal: true,
            commentary: 'Duplicate seq ball',
            totalScoreAfterBall: 1,
            wicketsAfterBall: 0,
          }),
        (err) => err.code === 11000
      );
    });
  });

  describe('Ball Simulator', () => {
    it('generates and persists all outcome types accurately (illegal balls do not advance legal count)', async () => {
      await testSimulator.generateAndPersistBall('four');
      await testSimulator.generateAndPersistBall('wide');
      await testSimulator.generateAndPersistBall('no-ball');
      await testSimulator.generateAndPersistBall('bye');
      await testSimulator.generateAndPersistBall('leg-bye');
      await testSimulator.generateAndPersistBall('wicket');
      await testSimulator.generateAndPersistBall('six');

      const balls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
      assert.equal(balls.length, 7);
      assert.deepEqual(
        balls.map((b) => b.seq),
        [1, 2, 3, 4, 5, 6, 7]
      );

      // Wide and no-ball must be marked illegal
      assert.equal(balls[1].extraType, 'wide');
      assert.equal(balls[1].isLegal, false);
      assert.equal(balls[2].extraType, 'no-ball');
      assert.equal(balls[2].isLegal, false);

      const score = calculateScore(balls, 1);
      // 7 deliveries, 2 illegal => 5 legal balls = 0.5 overs
      assert.equal(score.legalBalls, 5);
      assert.equal(score.overs, '0.5');
      assert.equal(score.wickets, 1);
    });

    it('runs continuously and generates multiple persisted deliveries automatically', async () => {
      await testSimulator.start();
      await new Promise((resolve) => setTimeout(resolve, 2100));
      testSimulator.stop();

      const balls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
      assert.ok(balls.length >= 2, `Expected >= 2 auto-generated balls, got ${balls.length}`);
      for (let i = 0; i < balls.length; i += 1) {
        assert.equal(balls[i].seq, i + 1);
      }
    });

    it('supports configurable probability distributions, presets, and validation', () => {
      const normalized = normalizeOutcomeWeights({ four: 2, six: 2 });
      assert.equal(normalized.length, 2);
      assert.equal(normalized[0].weight, 0.5);
      assert.equal(normalized[1].weight, 0.5);

      testSimulator.setOutcomeWeights('high-scoring');
      const active = testSimulator.getOutcomeWeights();
      const sum = active.reduce((acc, item) => acc + item.weight, 0);
      assert.ok(Math.abs(sum - 1) < 1e-9);

      // Deterministic random check selects expected outcome
      assert.equal(selectOutcome(normalized, () => 0.1), 'four');
      assert.equal(selectOutcome(normalized, () => 0.9), 'six');

      assert.throws(() => normalizeOutcomeWeights({ invalidOutcome: 1 }), /Invalid outcome key/i);
      assert.throws(() => normalizeOutcomeWeights({ dot: -1 }), /finite number >= 0/i);
      assert.throws(() => normalizeOutcomeWeights({ dot: 0 }), /greater than 0/i);
      assert.throws(() => testSimulator.setOutcomeWeights('unknown-preset'), /Unknown outcome weight preset/i);
    });

    it('rolls over innings cleanly when 10 wickets fall and maintains cricket invariants', async () => {
      for (let i = 0; i < 11; i += 1) {
        await testSimulator.generateAndPersistBall('wicket');
      }

      const balls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
      assert.equal(balls.length, 11);
      const innings1 = balls.filter((b) => b.innings === 1);
      const innings2 = balls.filter((b) => b.innings === 2);

      assert.equal(innings1.length, 10);
      assert.equal(innings2.length, 1);
      assert.equal(calculateScore(innings1).wickets, 10);
      assert.equal(calculateScore(innings2).wickets, 1);

      // Invariant: totalRuns === batterRuns + extraRuns for every persisted ball
      for (const b of balls) {
        assert.equal(b.totalRuns, b.batterRuns + b.extraRuns);
      }
    });
  });

  describe('REST APIs', () => {
    it('GET /api/matches returns demo match with live computed score', async () => {
      await testSimulator.generateAndPersistBall('four');
      await testSimulator.generateAndPersistBall('single');

      const res = await request(app).get('/api/matches');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.matches));
      const demo = res.body.matches.find((m) => m.id === 'demo');
      assert.ok(demo, 'Expected demo match in /api/matches');
      assert.equal(demo.score.totalRuns, 5);
      assert.equal(demo.score.overs, '0.2');
      assert.equal(demo.score.lastSeq, 2);
    });

    it('GET /api/matches/:id/balls?since=<seq> returns exact { balls: [...] } contract sorted ascending', async () => {
      for (let i = 0; i < 5; i += 1) {
        await testSimulator.generateAndPersistBall('single');
      }

      const res = await request(app).get('/api/matches/demo/balls?since=2');
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body), ['balls']);
      assert.deepEqual(
        res.body.balls.map((b) => b.seq),
        [3, 4, 5]
      );
    });

    it('returns proper errors for invalid matchId, missing match, and invalid since param', async () => {
      const missingRes = await request(app).get('/api/matches/nonexistent-match/balls');
      assert.equal(missingRes.status, 404);

      const badIdRes = await request(app).get('/api/matches/bad$id!/balls');
      assert.equal(badIdRes.status, 400);

      const badSinceRes = await request(app).get('/api/matches/demo/balls?since=abc');
      assert.equal(badSinceRes.status, 400);

      const negSinceRes = await request(app).get('/api/matches/demo/balls?since=-5');
      assert.equal(negSinceRes.status, 400);
    });
  });

  describe('WebSocket Live Broadcast, Isolation, Replay & Deduplication', () => {
    it('broadcasts live balls to multiple simultaneous clients of the same match only', async () => {
      const admin = await User.findOne({ email: 'system@krikbuzz.live' });
      await Match.create({
        slug: 'other-match',
        title: 'ENG vs SA - Other Match',
        format: 'T20',
        status: 'live',
        teamA: { name: 'England', shortName: 'ENG' },
        teamB: { name: 'South Africa', shortName: 'SA' },
        startTime: new Date(),
        createdBy: admin._id,
      });

      const clientA = await openWs('/ws?matchId=demo&since=0');
      const clientB = await openWs('/ws?matchId=demo&since=0');
      const clientOther = await openWs('/ws?matchId=other-match&since=0');

      // Allow initial replay step to complete
      await new Promise((resolve) => setTimeout(resolve, 100));

      await testSimulator.generateAndPersistBall('four');
      await testSimulator.generateAndPersistBall('six');

      const [msgsA, msgsB] = await Promise.all([
        waitForMessages(clientA.messages, 2),
        waitForMessages(clientB.messages, 2),
      ]);

      await new Promise((resolve) => setTimeout(resolve, 150));

      assert.deepEqual(
        msgsA.map((m) => ({ type: m.type, seq: m.seq })),
        [
          { type: 'ball', seq: 1 },
          { type: 'ball', seq: 2 },
        ]
      );
      assert.deepEqual(
        msgsB.map((m) => ({ type: m.type, seq: m.seq })),
        [
          { type: 'ball', seq: 1 },
          { type: 'ball', seq: 2 },
        ]
      );
      // Client subscribed to other-match MUST NOT receive demo deliveries
      assert.equal(clientOther.messages.length, 0);

      clientA.ws.close();
      clientB.ws.close();
      clientOther.ws.close();
    });

    it('replays missed balls on reconnect in order, with zero duplicates or gaps, then resumes live', async () => {
      // Initial client receives balls 1..2 then disconnects
      const firstClient = await openWs('/ws?matchId=demo&since=0');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await testSimulator.generateAndPersistBall('dot');
      await testSimulator.generateAndPersistBall('single');
      await waitForMessages(firstClient.messages, 2);
      firstClient.ws.close();
      await waitForClose(firstClient.ws);

      // While disconnected, balls 3, 4, 5 are generated
      await testSimulator.generateAndPersistBall('double');
      await testSimulator.generateAndPersistBall('four');
      await testSimulator.generateAndPersistBall('six');

      // Reconnect with since=2 and concurrently emit live balls 6 and 7 to stress race-condition handling
      const reconnectPromise = openWs('/ws?matchId=demo&since=2');
      const reconnected = await reconnectPromise;
      await testSimulator.generateAndPersistBall('single');
      await testSimulator.generateAndPersistBall('wicket');

      const replayedAndLive = await waitForMessages(reconnected.messages, 5);
      // Give a tiny window to confirm no duplicate frames arrive
      await new Promise((resolve) => setTimeout(resolve, 150));

      assert.deepEqual(
        reconnected.messages.map((m) => m.seq),
        [3, 4, 5, 6, 7]
      );
      assert.equal(replayedAndLive[0].type, 'ball');
      assert.ok(replayedAndLive[0].ball);

      reconnected.ws.close();
    });

    it('rejects invalid matchId or invalid since parameters with error JSON and close 1008', async () => {
      const badSince = await openWs('/ws?matchId=demo&since=notanumber');
      const badSinceClose = await waitForClose(badSince.ws);
      assert.equal(badSinceClose.code, 1008);
      assert.equal(badSince.messages[0]?.type, 'error');

      const unknownMatch = await openWs('/ws?matchId=does-not-exist&since=0');
      const unknownClose = await waitForClose(unknownMatch.ws);
      assert.equal(unknownClose.code, 1008);
      assert.equal(unknownMatch.messages[0]?.type, 'error');
    });
  });
});
