import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import request from 'supertest';
import WebSocket from 'ws';
import { MongoMemoryServer } from 'mongodb-memory-server';

import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import User from '../src/models/User.js';
import Match from '../src/models/Match.js';
import Ball from '../src/models/Ball.js';
import Counter from '../src/models/Counter.js';
import Prediction from '../src/models/Prediction.js';
import UserPrediction from '../src/models/UserPrediction.js';
import Leaderboard from '../src/models/Leaderboard.js';
import Chat from '../src/models/Chat.js';
import { BallSimulator, ballSimulator } from '../src/services/ballSimulator.js';
import { attachWebSocketServer } from '../src/services/wsServer.js';
import { chatRateLimiter } from '../src/services/chatRateLimiter.js';
import { askRateLimiter } from '../src/controllers/askController.js';
import { calculateScore } from '../src/services/scoreCalculator.js';

function waitForOpen(ws, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) return resolve();
    const timer = setTimeout(() => reject(new Error('WS open timeout')), timeoutMs);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForClose(ws, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function collectMessages(ws, predicate, count, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const matched = [];
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timed out waiting for ${count} messages; got ${matched.length}`));
    }, timeoutMs);

    function onMessage(raw) {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (predicate(parsed)) {
        matched.push(parsed);
        if (matched.length >= count) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(matched);
        }
      }
    }

    ws.on('message', onMessage);
  });
}

async function signupUser(app, name, email, password = 'Password123!') {
  const res = await request(app)
    .post('/api/auth/signup')
    .send({ name, email, password });
  assert.equal(res.status, 201);
  return { token: res.body.token, user: res.body.user };
}

async function waitForCondition(fn, timeoutMs = 3000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

describe('Krikbuzz Live - Day 5 End-to-End Integration & Reliability Suite', () => {
  let mongoServer;
  let app;
  let server;
  let wsManager;
  let simulator;
  let wsBaseUrl;

  before(async () => {
    process.env.JWT_SECRET = 'day5-e2e-test-secret-key-min-length';
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri());
    app = createApp();
  });

  after(async () => {
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    chatRateLimiter.reset();
    askRateLimiter.reset();

    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Counter.deleteMany({}),
      Prediction.deleteMany({}),
      UserPrediction.deleteMany({}),
      Leaderboard.deleteMany({}),
      Chat.deleteMany({}),
    ]);

    simulator = new BallSimulator({
      matchId: 'demo',
      intervalMs: 3000,
      maxOversPerInnings: 2,
    });
    await simulator.initialize();

    server = http.createServer(app);
    wsManager = attachWebSocketServer(server, simulator);
    app.locals.wsManager = wsManager;

    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    wsBaseUrl = `ws://127.0.0.1:${port}/ws`;
  });

  afterEach(async () => {
    simulator.stop();
    await wsManager.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('uses a 3-second default interval for the demo ball simulator', () => {
    const defaultSim = new BallSimulator({ matchId: 'demo' });
    assert.equal(env.SIMULATOR_INTERVAL_MS, 3000);
    assert.equal(defaultSim.intervalMs, 3000);
    assert.equal(ballSimulator.intervalMs, 3000);
  });

  it('integrates scoreboard, extras, wickets, overs, WS delivery, AI commentary, and prediction snapshots', async () => {
    const ws = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0&channels=all`);
    await waitForOpen(ws);

    const outcomes = ['four', 'wide', 'six', 'no-ball', 'single', 'bye', 'wicket', 'dot'];
    const ballPromise = collectMessages(ws, (m) => m.type === 'ball', outcomes.length);
    const commentaryPromise = collectMessages(ws, (m) => m.type === 'commentary', outcomes.length);
    const predictionPromise = collectMessages(ws, (m) => m.type === 'prediction', outcomes.length);

    for (const outcome of outcomes) {
      await simulator.generateAndPersistBall(outcome);
    }

    const [ballMsgs, commentaryMsgs, predictionMsgs] = await Promise.all([
      ballPromise,
      commentaryPromise,
      predictionPromise,
    ]);

    // Strictly ascending seq with zero duplicates
    const seqs = ballMsgs.map((m) => m.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(new Set(seqs).size, outcomes.length);

    // Every ball received async commentary & live prediction update
    assert.equal(commentaryMsgs.length, outcomes.length);
    assert.equal(predictionMsgs.length, outcomes.length);
    for (const p of predictionMsgs) {
      assert.equal(Math.round((p.prediction.teamAWinProb + p.prediction.teamBWinProb) * 10) / 10, 100);
    }

    // Wait for MongoDB commentary persistence and verify API consistency
    const persisted = await waitForCondition(async () => {
      const count = await Ball.countDocuments({
        matchId: 'demo',
        aiCommentary: { $ne: '' },
      });
      return count === outcomes.length;
    });
    assert.equal(persisted, true);

    const matchesRes = await request(app).get('/api/matches');
    assert.equal(matchesRes.status, 200);
    const demo = matchesRes.body.matches.find((m) => m.id === 'demo');
    assert.ok(demo);

    const dbBalls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    const expected = calculateScore(dbBalls, 1);

    // 6 legal balls out of 8 deliveries (wide & no-ball are illegal) -> overs = 1.0
    assert.equal(expected.legalBalls, 6);
    assert.equal(expected.overs, '1.0');
    assert.equal(expected.wickets, 1);
    assert.equal(demo.score.totalRuns, expected.totalRuns);
    assert.equal(demo.score.wickets, expected.wickets);
    assert.equal(demo.score.overs, expected.overs);
    assert.equal(demo.score.extraRuns, expected.extraRuns);
    assert.equal(demo.score.runRate, expected.runRate);

    // Verify Prediction history snapshots were persisted per over
    const predRes = await request(app).get('/api/matches/demo/prediction');
    assert.equal(predRes.status, 200);
    assert.ok(predRes.body.history.length >= 1);

    ws.close();
    await waitForClose(ws);
  });

  it('transitions cleanly from innings 1 to innings 2 and grounds Ask the Match in chase data', async () => {
    // End innings 1 cleanly using 10 wickets
    for (let i = 0; i < 10; i++) {
      await simulator.generateAndPersistBall('wicket');
    }

    // First ball of innings 2
    const inn2Ball1 = await simulator.generateAndPersistBall('four');
    assert.equal(inn2Ball1.innings, 2);
    assert.equal(inn2Ball1.over, 0);
    assert.equal(inn2Ball1.ballInOver, 1);
    assert.equal(inn2Ball1.totalScoreAfterBall, 4);
    assert.equal(inn2Ball1.wicketsAfterBall, 0);

    const inn2Ball2 = await simulator.generateAndPersistBall('single');
    assert.equal(inn2Ball2.innings, 2);
    assert.equal(inn2Ball2.totalScoreAfterBall, 5);

    const matchCheck = await Match.findOne({ slug: 'demo' }).lean();
    assert.equal(matchCheck.currentInnings, 2);
    assert.equal(matchCheck.teamB.score, 5);
    assert.equal(matchCheck.teamB.wickets, 0);
    assert.equal(matchCheck.teamB.overs, 0.2);

    // Ask the Match should recognize innings 2 score and chase context
    const askRes = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'Who is currently batting?' });
    assert.equal(askRes.status, 200);
    assert.equal(askRes.body.factsSummary.score, '5/0');
    assert.equal(askRes.body.factsSummary.overs, '0.2');
    assert.equal(askRes.body.factsSummary.target, 1);
    assert.match(askRes.body.answer, /Australia/i);
  });

  it('recovers seamlessly from WebSocket disconnection with exact replay and zero duplicates', async () => {
    const ws1 = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0`);
    await waitForOpen(ws1);

    const initialPromise = collectMessages(ws1, (m) => m.type === 'ball', 3);
    await simulator.generateAndPersistBall('single');
    await simulator.generateAndPersistBall('four');
    await simulator.generateAndPersistBall('dot');
    const initial = await initialPromise;
    assert.deepEqual(initial.map((m) => m.seq), [1, 2, 3]);

    // Disconnect client
    ws1.close();
    await waitForClose(ws1);

    // Generate deliveries while client is offline
    await simulator.generateAndPersistBall('six');
    await simulator.generateAndPersistBall('wide');
    await simulator.generateAndPersistBall('double');

    // Reconnect from last received seq (3)
    const ws2 = new WebSocket(`${wsBaseUrl}?matchId=demo&since=3&channels=all`);
    await waitForOpen(ws2);

    const recoveryPromise = collectMessages(ws2, (m) => m.type === 'ball', 4);

    // Emit one more live ball right after reconnect
    await simulator.generateAndPersistBall('four');
    const recovered = await recoveryPromise;

    const recoveredSeqs = recovered.map((m) => m.seq);
    assert.deepEqual(recoveredSeqs, [4, 5, 6, 7]);
    assert.equal(new Set(recoveredSeqs).size, 4);

    ws2.close();
    await waitForClose(ws2);
  });

  it('handles predictions, duplicate rejection, settlement, and multi-user leaderboard rankings', async () => {
    const admin = await User.create({
      name: 'Admin User',
      email: 'admin5@krikbuzz.live',
      password: 'Password123!',
      role: 'admin',
    });
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin5@krikbuzz.live', password: 'Password123!' });
    const adminToken = adminLogin.body.token;
    assert.ok(admin);

    const fanA = await signupUser(app, 'Alice', 'alice5@krikbuzz.live');
    const fanB = await signupUser(app, 'Bob', 'bob5@krikbuzz.live');

    // Both fans submit predictions
    const predA = await request(app)
      .post('/api/matches/demo/predictions/user')
      .set('Authorization', `Bearer ${fanA.token}`)
      .send({ predictedWinner: 'teamA' });
    assert.equal(predA.status, 201);

    // Duplicate prediction rejected with 409
    const dupA = await request(app)
      .post('/api/matches/demo/predictions/user')
      .set('Authorization', `Bearer ${fanA.token}`)
      .send({ predictedWinner: 'teamB' });
    assert.equal(dupA.status, 409);

    const predB = await request(app)
      .post('/api/matches/demo/predictions/user')
      .set('Authorization', `Bearer ${fanB.token}`)
      .send({ predictedWinner: 'teamB' });
    assert.equal(predB.status, 201);

    // Verify /predictions/me
    const meA = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fanA.token}`);
    assert.equal(meA.status, 200);
    assert.equal(meA.body.prediction.predictedWinner, 'teamA');

    // Non-admin cannot settle
    const forbidden = await request(app)
      .post('/api/matches/demo/predictions/settle')
      .set('Authorization', `Bearer ${fanA.token}`)
      .send({ winnerTeam: 'teamA' });
    assert.equal(forbidden.status, 403);

    // Admin settles predictions with teamA as winner
    const settleRes = await request(app)
      .post('/api/matches/demo/predictions/settle')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ winnerTeam: 'teamA' });
    assert.equal(settleRes.status, 200);
    assert.equal(settleRes.body.settledCount, 2);
    assert.equal(settleRes.body.correctCount, 1);

    // Re-settling does not double-score
    const settleAgain = await request(app)
      .post('/api/matches/demo/predictions/settle')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ winnerTeam: 'teamA' });
    assert.equal(settleAgain.status, 200);
    assert.equal(settleAgain.body.settledCount, 0);

    // Check leaderboard rankings & accuracy
    const lbRes = await request(app).get('/api/leaderboard?limit=10');
    assert.equal(lbRes.status, 200);
    assert.equal(lbRes.body.leaderboard.length, 2);
    assert.equal(lbRes.body.leaderboard[0].displayName, 'Alice');
    assert.equal(lbRes.body.leaderboard[0].score, 10);
    assert.equal(lbRes.body.leaderboard[0].accuracy, 100);
    assert.equal(lbRes.body.leaderboard[1].displayName, 'Bob');
    assert.equal(lbRes.body.leaderboard[1].score, 0);
    assert.equal(lbRes.body.leaderboard[1].accuracy, 0);
  });

  it('supports concurrent multi-user AI-moderated chat over REST and WebSocket without duplicates', async () => {
    const fan1 = await signupUser(app, 'ViratFan', 'virat5@krikbuzz.live');
    const fan2 = await signupUser(app, 'RohitFan', 'rohit5@krikbuzz.live');

    const ws1 = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0&token=${fan1.token}`);
    const ws2 = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0&token=${fan2.token}`);
    await Promise.all([waitForOpen(ws1), waitForOpen(ws2)]);

    const ws1ChatPromise = collectMessages(ws1, (m) => m.type === 'chat', 2);
    const ws2ChatPromise = collectMessages(ws2, (m) => m.type === 'chat', 2);

    // Two different users send clean messages concurrently
    const [r1, r2, blocked] = await Promise.all([
      request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fan1.token}`)
        .send({ message: 'What a cover drive!' }),
      request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fan2.token}`)
        .send({ message: 'India looking strong tonight!' }),
      request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fan1.token}`)
        .send({ message: 'You idiot scammer go die' }),
    ]);

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    // Blocked either by rate limit (429) or moderation (422), never accepted (201)
    assert.ok(blocked.status === 422 || blocked.status === 429);

    const [ws1Msgs, ws2Msgs] = await Promise.all([ws1ChatPromise, ws2ChatPromise]);
    assert.equal(ws1Msgs.length, 2);
    assert.equal(ws2Msgs.length, 2);
    assert.equal(new Set(ws1Msgs.map((m) => m.message.id)).size, 2);
    assert.equal(new Set(ws2Msgs.map((m) => m.message.id)).size, 2);

    // Verify persisted history matches approved messages only
    const historyRes = await request(app).get('/api/matches/demo/chat?limit=50');
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.body.messages.length, 2);

    ws1.close();
    ws2.close();
    await Promise.all([waitForClose(ws1), waitForClose(ws2)]);
  });

  it('maintains API reliability for invalid match IDs, bad query params, and auth checks', async () => {
    const [notFound, badSince, unauthPred, unauthChat, emptyAsk] = await Promise.all([
      request(app).get('/api/matches/nonexistent-match/balls'),
      request(app).get('/api/matches/demo/balls?since=abc'),
      request(app).post('/api/matches/demo/predictions/user').send({ predictedWinner: 'teamA' }),
      request(app).post('/api/matches/demo/chat').send({ message: 'hello' }),
      request(app).post('/api/matches/demo/ask').send({ question: '   ' }),
    ]);

    assert.equal(notFound.status, 404);
    assert.equal(badSince.status, 400);
    assert.equal(unauthPred.status, 401);
    assert.equal(unauthChat.status, 401);
    assert.equal(emptyAsk.status, 400);
  });
});
