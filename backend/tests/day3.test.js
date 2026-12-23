import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import request from 'supertest';
import WebSocket from 'ws';
import { MongoMemoryServer } from 'mongodb-memory-server';

import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import User from '../src/models/User.js';
import Match from '../src/models/Match.js';
import Ball from '../src/models/Ball.js';
import Chat from '../src/models/Chat.js';
import UserPrediction from '../src/models/UserPrediction.js';
import Leaderboard from '../src/models/Leaderboard.js';
import { calculateWinProbability } from '../src/services/winProbability.js';
import {
  settleMatchPredictions,
  getLeaderboard,
  POINTS_PER_CORRECT_PREDICTION,
} from '../src/services/leaderboardService.js';
import { ChatRateLimiter, chatRateLimiter } from '../src/services/chatRateLimiter.js';
import { checkRuleBasedModeration, moderateMessage } from '../src/services/chatModeration.js';
import { attachWebSocketServer } from '../src/services/wsServer.js';
import { BallSimulator } from '../src/services/ballSimulator.js';
import { generateToken } from '../src/utils/generateToken.js';

function makeBalls(count, { innings = 1, batterRuns = 1, isWicket = false, isLegal = true, startSeq = 1 } = {}) {
  return Array.from({ length: count }, (_, idx) => ({
    seq: startSeq + idx,
    innings,
    batterRuns,
    extraRuns: isLegal ? 0 : 1,
    extraType: isLegal ? 'none' : 'wide',
    totalRuns: isLegal ? batterRuns : batterRuns + 1,
    isLegal,
    isWicket: isWicket && idx === count - 1,
  }));
}

function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };

    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

describe('Krikbuzz Live - Day 3 Predictions, Leaderboard & AI-Moderated Chat', () => {
  let mongoServer;
  let app;
  let server;
  let wsManager;
  let port;
  let simulator;

  let adminUser;
  let adminToken;
  let fanA;
  let fanAToken;
  let fanB;
  let fanBToken;
  let demoMatch;

  before(async () => {
    process.env.JWT_SECRET = 'test_day3_secret_key_for_jwt_signing_12345';
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri());

    app = createApp();
    server = http.createServer(app);
    simulator = new BallSimulator({ matchId: 'demo', intervalMs: 5000 });
    wsManager = attachWebSocketServer(server, simulator);
    app.locals.wsManager = wsManager;

    await new Promise((resolve) => server.listen(0, resolve));
    port = server.address().port;
  });

  after(async () => {
    simulator.stop();
    await wsManager.close();
    await new Promise((resolve) => server.close(resolve));
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Chat.deleteMany({}),
      UserPrediction.deleteMany({}),
      Leaderboard.deleteMany({}),
    ]);
    chatRateLimiter.reset();

    adminUser = await User.create({
      name: 'Admin Mod',
      email: 'admin@krikbuzz.live',
      password: 'Password123!',
      role: 'admin',
    });
    adminToken = generateToken(adminUser);

    fanA = await User.create({
      name: 'Fan One',
      email: 'fan1@krikbuzz.live',
      password: 'Password123!',
      role: 'fan',
    });
    fanAToken = generateToken(fanA);

    fanB = await User.create({
      name: 'Fan Two',
      email: 'fan2@krikbuzz.live',
      password: 'Password123!',
      role: 'fan',
    });
    fanBToken = generateToken(fanB);

    demoMatch = await Match.create({
      slug: 'demo',
      title: 'IND vs AUS - Day 3 Test Match',
      format: 'T20',
      status: 'live',
      teamA: { name: 'India', shortName: 'IND', score: 0, wickets: 0, overs: 0 },
      teamB: { name: 'Australia', shortName: 'AUS', score: 0, wickets: 0, overs: 0 },
      venue: 'Wankhede Stadium',
      startTime: new Date(),
      currentInnings: 1,
      createdBy: adminUser._id,
    });
  });

  describe('Win Probability Engine', () => {
    it('returns balanced 50/50 for pre-match and incomplete match info', () => {
      const preMatch = calculateWinProbability(demoMatch, []);
      assert.equal(preMatch.teamAWinProb, 50);
      assert.equal(preMatch.teamBWinProb, 50);
      assert.equal(preMatch.teamAWinProb + preMatch.teamBWinProb, 100);
      assert.equal(preMatch.phase, 'pre-match');

      const incomplete = calculateWinProbability(null, []);
      assert.equal(incomplete.teamAWinProb + incomplete.teamBWinProb, 100);
      assert.equal(incomplete.teamAWinProb, 50);
    });

    it('increases batting team probability when scoring well above par', () => {
      // 60 legal balls (10 overs), 120 runs (12 rpo), 0 wickets -> way above T20 par
      const strongBalls = makeBalls(60, { innings: 1, batterRuns: 2 });
      const pred = calculateWinProbability(demoMatch, strongBalls);
      assert.equal(Math.round((pred.teamAWinProb + pred.teamBWinProb) * 10) / 10, 100);
      assert.ok(pred.teamAWinProb > 65, `Expected teamA > 65, got ${pred.teamAWinProb}`);
      assert.ok(pred.projectedScore > 180);
    });

    it('handles 2nd innings chase pressure, target reached, and all-out edge cases', () => {
      // 1st innings: 160 runs in 120 legal balls
      const inn1 = makeBalls(60, { innings: 1, batterRuns: 2, startSeq: 1 });
      const inn1Rest = makeBalls(60, { innings: 1, batterRuns: 1, startSeq: 61 }); // total = 180

      // Case A: Chasing team cruising (100 off 40 balls, target 181)
      const inn2Good = makeBalls(40, { innings: 2, batterRuns: 2, startSeq: 121 }); // 80 off 40
      const chasePred = calculateWinProbability(demoMatch, [...inn1, ...inn1Rest, ...inn2Good]);
      assert.equal(chasePred.target, 181);
      assert.equal(chasePred.runsNeeded, 101);
      assert.equal(chasePred.ballsRemaining, 80);
      assert.equal(Math.round((chasePred.teamAWinProb + chasePred.teamBWinProb) * 10) / 10, 100);
      assert.ok(chasePred.teamBWinProb > 50, `Expected chasing teamB > 50, got ${chasePred.teamBWinProb}`);

      // Case B: Target reached -> chasing teamB = 100%, teamA = 0%
      const inn2Win = makeBalls(40, { innings: 2, batterRuns: 6, startSeq: 121 }); // 240 >= 181
      const wonPred = calculateWinProbability(demoMatch, [...inn1, ...inn1Rest, ...inn2Win]);
      assert.equal(wonPred.teamBWinProb, 100);
      assert.equal(wonPred.teamAWinProb, 0);
      assert.equal(wonPred.phase, 'completed');

      // Case C: Chasing team runs out of balls short of target -> teamA = 100%
      const inn2Short = makeBalls(120, { innings: 2, batterRuns: 1, startSeq: 121 }); // 120 < 181
      const defendedPred = calculateWinProbability(demoMatch, [...inn1, ...inn1Rest, ...inn2Short]);
      assert.equal(defendedPred.teamAWinProb, 100);
      assert.equal(defendedPred.teamBWinProb, 0);
      assert.equal(defendedPred.phase, 'completed');
    });

    it('GET /api/matches/:id/prediction returns live probability JSON', async () => {
      const res = await request(app).get('/api/matches/demo/prediction').expect(200);
      assert.equal(res.body.matchId, 'demo');
      assert.equal(res.body.prediction.teamAWinProb + res.body.prediction.teamBWinProb, 100);
      assert.ok(Array.isArray(res.body.prediction.factors));
    });
  });

  describe('User Predictions & Leaderboard', () => {
    it('prevents duplicate predictions for the same user on the same match', async () => {
      await request(app)
        .post('/api/matches/demo/predictions/user')
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ predictedWinner: 'teamA' })
        .expect(201);

      const dup = await request(app)
        .post('/api/matches/demo/predictions/user')
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ predictedWinner: 'teamB' })
        .expect(409);

      assert.match(dup.body.error, /already submitted/i);
    });

    it('settles predictions, ranks users by score, and prevents duplicate scoring', async () => {
      await request(app)
        .post('/api/matches/demo/predictions/user')
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ predictedWinner: 'teamA' })
        .expect(201);

      await request(app)
        .post('/api/matches/demo/predictions/user')
        .set('Authorization', `Bearer ${fanBToken}`)
        .send({ predictedWinner: 'teamB' })
        .expect(201);

      // Non-admin cannot settle
      await request(app)
        .post('/api/matches/demo/predictions/settle')
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ winnerTeam: 'teamA' })
        .expect(403);

      // Admin settles first time
      const firstSettle = await request(app)
        .post('/api/matches/demo/predictions/settle')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ winnerTeam: 'teamA' })
        .expect(200);

      assert.equal(firstSettle.body.settledCount, 2);
      assert.equal(firstSettle.body.correctCount, 1);
      assert.equal(firstSettle.body.pointsDistributed, POINTS_PER_CORRECT_PREDICTION);

      // Admin settles second time -> ZERO duplicate scoring
      const secondSettle = await settleMatchPredictions(demoMatch._id, 'teamA');
      assert.equal(secondSettle.settledCount, 0);
      assert.equal(secondSettle.pointsDistributed, 0);

      // Verify persistent leaderboard ranking
      const lbRes = await request(app).get('/api/leaderboard').expect(200);
      assert.equal(lbRes.body.leaderboard.length, 2);
      assert.equal(lbRes.body.leaderboard[0].displayName, 'Fan One');
      assert.equal(lbRes.body.leaderboard[0].score, POINTS_PER_CORRECT_PREDICTION);
      assert.equal(lbRes.body.leaderboard[0].correctPredictions, 1);
      assert.equal(lbRes.body.leaderboard[0].totalPredictions, 1);
      assert.equal(lbRes.body.leaderboard[0].accuracy, 100);

      assert.equal(lbRes.body.leaderboard[1].displayName, 'Fan Two');
      assert.equal(lbRes.body.leaderboard[1].score, 0);
      assert.equal(lbRes.body.leaderboard[1].accuracy, 0);

      // Confirm persisted directly in MongoDB
      const dbEntries = await getLeaderboard(10);
      assert.equal(dbEntries[0].rank, 1);
      assert.equal(dbEntries[0].score, POINTS_PER_CORRECT_PREDICTION);
    });
  });

  describe('AI-Moderated Live Chat & Rate Limiting', () => {
    it('blocks spam and abusive language with rule-based moderation', () => {
      const clean = checkRuleBasedModeration('What a massive six by Kohli!');
      assert.equal(clean.allowed, true);

      const abuse = checkRuleBasedModeration('You are a fucking idiot');
      assert.equal(abuse.allowed, false);
      assert.equal(abuse.category, 'abuse');

      const spamChars = checkRuleBasedModeration('gooooooooooal spam');
      assert.equal(spamChars.allowed, false);
      assert.equal(spamChars.category, 'spam');

      const spamLinks = checkRuleBasedModeration('Check https://a.com and https://b.com now');
      assert.equal(spamLinks.allowed, false);
      assert.equal(spamLinks.category, 'spam');
    });

    it('supports AI moderation via mocked LLM and falls back safely on failure', async () => {
      const blockedByAi = await moderateMessage('Subtle inappropriate message', {
        apiKey: 'mock-key',
        fetchFn: async () => ({
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    allowed: false,
                    reason: 'Harassment detected',
                    category: 'abuse',
                  }),
                },
              },
            ],
          }),
        }),
      });
      assert.equal(blockedByAi.allowed, false);
      assert.equal(blockedByAi.source, 'ai');

      const fallbackOnError = await moderateMessage('Great bowling spell!', {
        apiKey: 'mock-key',
        fetchFn: async () => {
          throw new Error('Network timeout');
        },
      });
      assert.equal(fallbackOnError.allowed, true);
      assert.equal(fallbackOnError.source, 'fallback');
    });

    it('enforces per-user sliding-window rate limiting', () => {
      const limiter = new ChatRateLimiter({ windowMs: 10_000, maxMessages: 2, minCooldownMs: 500 });
      assert.equal(limiter.check('u1', 1000).allowed, true);
      // Cooldown block
      assert.equal(limiter.check('u1', 1100).allowed, false);
      // Second valid message
      assert.equal(limiter.check('u1', 2000).allowed, true);
      // Burst cap exceeded
      assert.equal(limiter.check('u1', 3000).allowed, false);
      // Allowed again after window expires
      assert.equal(limiter.check('u1', 12_000).allowed, true);
    });

    it('blocks unauthorized REST chat posts and broadcasts approved messages via WebSocket', async () => {
      await request(app)
        .post('/api/matches/demo/chat')
        .send({ message: 'Should fail without token' })
        .expect(401);

      const ws = new WebSocket(`ws://localhost:${port}/ws?matchId=demo&since=0`);
      await new Promise((resolve) => ws.once('open', resolve));

      const chatPromise = waitForMessage(ws, (m) => m.type === 'chat');

      const postRes = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ message: 'What a match so far!' })
        .expect(201);

      assert.equal(postRes.body.message.userName, 'Fan One');
      assert.equal(postRes.body.message.message, 'What a match so far!');

      const received = await chatPromise;
      assert.equal(received.message.message, 'What a match so far!');

      // Verify persistence in GET /api/matches/demo/chat
      const historyRes = await request(app).get('/api/matches/demo/chat').expect(200);
      assert.equal(historyRes.body.messages.length, 1);
      assert.equal(historyRes.body.messages[0].message, 'What a match so far!');

      ws.close();
    });

    it('rejects unauthorized WebSocket chat events cleanly', async () => {
      const ws = new WebSocket(`ws://localhost:${port}/ws?matchId=demo&since=0`);
      await new Promise((resolve) => ws.once('open', resolve));

      const errPromise = waitForMessage(ws, (m) => m.type === 'chat_error');
      ws.send(JSON.stringify({ type: 'chat', text: 'Sneaky unauth message' }));

      const errMsg = await errPromise;
      assert.equal(errMsg.code, 'UNAUTHORIZED');

      ws.close();
    });
  });
});
