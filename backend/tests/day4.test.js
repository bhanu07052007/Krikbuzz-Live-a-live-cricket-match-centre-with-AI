import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import request from 'supertest';
import WebSocket from 'ws';
import { MongoMemoryServer } from 'mongodb-memory-server';

import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import Match from '../src/models/Match.js';
import Ball from '../src/models/Ball.js';
import User from '../src/models/User.js';
import {
  buildCommentaryContext,
  buildFallbackCommentary,
  generateCommentaryText,
  generateAndPersistBallCommentary,
} from '../src/services/aiCommentary.js';
import {
  buildMatchContext,
  buildFallbackMatchAnswer,
  answerMatchQuestion,
} from '../src/services/askMatchService.js';
import { askRateLimiter } from '../src/controllers/askController.js';
import { attachWebSocketServer } from '../src/services/wsServer.js';
import { BallSimulator } from '../src/services/ballSimulator.js';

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

describe('Krikbuzz Live - Day 4 AI Commentary, Ask the Match & Integration', () => {
  let mongoServer;
  let app;
  let adminUser;
  let matchDoc;

  before(async () => {
    process.env.JWT_SECRET = 'day4-test-secret-key-min-length';
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri());
    app = createApp();
  });

  after(async () => {
    await disconnectDB();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    askRateLimiter.reset();
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
    ]);

    adminUser = await User.create({
      name: 'Day4 Admin',
      email: 'admin4@krikbuzz.live',
      password: 'Password123!',
      role: 'admin',
    });

    matchDoc = await Match.create({
      slug: 'demo',
      title: 'IND vs AUS - Day 4 Test T20I',
      format: 'T20',
      status: 'live',
      teamA: { name: 'India', shortName: 'IND', score: 0, wickets: 0, overs: 0 },
      teamB: { name: 'Australia', shortName: 'AUS', score: 0, wickets: 0, overs: 0 },
      venue: 'Wankhede Stadium, Mumbai',
      startTime: new Date(),
      currentInnings: 1,
      createdBy: adminUser._id,
    });
  });

  async function seedSampleBalls() {
    const docs = [
      {
        match: matchDoc._id,
        matchId: 'demo',
        seq: 1,
        innings: 1,
        over: 0,
        ballNumber: 1,
        ballInOver: 1,
        striker: 'Rohit Sharma',
        nonStriker: 'Virat Kohli',
        bowler: 'Mitchell Starc',
        runs: 4,
        batterRuns: 4,
        extraRuns: 0,
        totalRuns: 4,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: 'Base four commentary.',
        totalScoreAfterBall: 4,
        wicketsAfterBall: 0,
      },
      {
        match: matchDoc._id,
        matchId: 'demo',
        seq: 2,
        innings: 1,
        over: 0,
        ballNumber: 2,
        ballInOver: 2,
        striker: 'Rohit Sharma',
        nonStriker: 'Virat Kohli',
        bowler: 'Mitchell Starc',
        runs: 6,
        batterRuns: 6,
        extraRuns: 0,
        totalRuns: 6,
        extraType: 'none',
        isLegal: true,
        isWicket: false,
        wicketType: 'none',
        commentary: 'Base six commentary.',
        totalScoreAfterBall: 10,
        wicketsAfterBall: 0,
      },
      {
        match: matchDoc._id,
        matchId: 'demo',
        seq: 3,
        innings: 1,
        over: 0,
        ballNumber: 3,
        ballInOver: 3,
        striker: 'Rohit Sharma',
        nonStriker: 'Virat Kohli',
        bowler: 'Pat Cummins',
        runs: 0,
        batterRuns: 0,
        extraRuns: 0,
        totalRuns: 0,
        extraType: 'none',
        isLegal: true,
        isWicket: true,
        wicketType: 'bowled',
        commentary: 'Base wicket commentary.',
        totalScoreAfterBall: 10,
        wicketsAfterBall: 1,
      },
    ];
    return Ball.insertMany(docs);
  }

  describe('AI-Powered Cricket Commentary', () => {
    it('builds rich contextual match data including recent deliveries and score', async () => {
      const balls = await seedSampleBalls();
      const ctx = buildCommentaryContext(matchDoc, balls[2], balls);

      assert.equal(ctx.battingTeam, 'India');
      assert.equal(ctx.bowlingTeam, 'Australia');
      assert.equal(ctx.striker, 'Rohit Sharma');
      assert.equal(ctx.bowler, 'Pat Cummins');
      assert.equal(ctx.isWicket, true);
      assert.equal(ctx.score, '10/1');
      assert.equal(ctx.overs, '0.3');
      assert.equal(ctx.previousDeliveries.length, 2);
      assert.match(ctx.situation, /wicket/i);
    });

    it('generates fallback contextual commentary when no LLM key is set', async () => {
      const balls = await seedSampleBalls();
      const ctxSix = buildCommentaryContext(matchDoc, balls[1], balls);
      const res = await generateCommentaryText(ctxSix, { apiKey: '' });

      assert.equal(res.source, 'fallback');
      assert.match(res.commentary, /Rohit Sharma/);
      assert.match(res.commentary, /Mitchell Starc/);
      assert.match(res.commentary, /10\/0/);

      const fallbackWicket = buildFallbackCommentary(
        buildCommentaryContext(matchDoc, balls[2], balls)
      );
      assert.match(fallbackWicket, /breakthrough/i);
      assert.match(fallbackWicket, /Pat Cummins/);
    });

    it('calls mocked LLM provider and falls back gracefully on API error', async () => {
      const balls = await seedSampleBalls();
      const ctx = buildCommentaryContext(matchDoc, balls[0], balls);

      const aiRes = await generateCommentaryText(ctx, {
        apiKey: 'test-key',
        fetchFn: async () => ({
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: 'Brilliant drive by Rohit Sharma off Starc! India race to 4/0.',
                },
              },
            ],
          }),
        }),
      });
      assert.equal(aiRes.source, 'ai');
      assert.match(aiRes.commentary, /Rohit Sharma/);

      const failRes = await generateCommentaryText(ctx, {
        apiKey: 'test-key',
        fetchFn: async () => {
          throw new Error('Provider timeout');
        },
      });
      assert.equal(failRes.source, 'fallback');
      assert.ok(failRes.commentary.length > 10);
    });

    it('persists commentary to MongoDB and prevents duplicate generation', async () => {
      const balls = await seedSampleBalls();
      const targetBall = balls[0];

      const first = await generateAndPersistBallCommentary(matchDoc, targetBall, {
        apiKey: 'test-key',
        fetchFn: async () => ({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: 'First AI commentary line.' } }],
          }),
        }),
      });

      assert.ok(first);
      assert.equal(first.commentarySource, 'ai');
      assert.equal(first.commentary, 'First AI commentary line.');

      const updated = await Ball.findById(targetBall._id).lean();
      assert.equal(updated.aiCommentary, 'First AI commentary line.');
      assert.equal(updated.commentarySource, 'ai');
      assert.ok(updated.commentaryGeneratedAt);

      // Second call for the same ball must skip duplicate generation
      const second = await generateAndPersistBallCommentary(matchDoc, targetBall, {
        apiKey: 'test-key',
        fetchFn: async () => {
          throw new Error('Should not be called twice');
        },
      });
      assert.equal(second, null);
    });

    it('broadcasts async commentary event over WebSocket after ball event', async () => {
      const simulator = new BallSimulator({ matchId: 'demo', intervalMs: 5000 });
      await simulator.initialize();
      const server = http.createServer(app);
      const wsManager = attachWebSocketServer(server, simulator);

      await new Promise((resolve) => server.listen(0, resolve));
      const { port } = server.address();

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&channels=all`);
      await new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('error', reject);
      });

      const ballPromise = waitForMessage(ws, (m) => m.type === 'ball');
      const commentaryPromise = waitForMessage(ws, (m) => m.type === 'commentary');

      const createdBall = await simulator.generateAndPersistBall('four');
      const ballMsg = await ballPromise;
      const commentaryMsg = await commentaryPromise;

      assert.equal(ballMsg.seq, createdBall.seq);
      assert.equal(commentaryMsg.seq, createdBall.seq);
      assert.equal(commentaryMsg.matchId, 'demo');
      assert.ok(commentaryMsg.commentary.length > 0);
      assert.ok(['ai', 'fallback'].includes(commentaryMsg.commentarySource));

      ws.close();
      simulator.stop();
      await wsManager.close();
      await new Promise((resolve) => server.close(resolve));
    });
  });

  describe('Ask the Match AI Assistant', () => {
    it('computes accurate batting, bowling, and chase context', async () => {
      const balls = await seedSampleBalls();
      const ctx = buildMatchContext(matchDoc, balls);

      assert.equal(ctx.score, 10);
      assert.equal(ctx.wickets, 1);
      assert.equal(ctx.overs, '0.3');
      assert.equal(ctx.oversRemaining, '19.3');
      assert.equal(ctx.topScorer.name, 'Rohit Sharma');
      assert.equal(ctx.topScorer.runs, 10);
      assert.equal(ctx.topBowler.name, 'Pat Cummins');
      assert.equal(ctx.topBowler.wickets, 1);
    });

    it('answers common cricket questions accurately in fallback mode', async () => {
      const balls = await seedSampleBalls();
      const ctx = buildMatchContext(matchDoc, balls);

      assert.match(buildFallbackMatchAnswer('Who is currently batting?', ctx), /Rohit Sharma/);
      assert.match(buildFallbackMatchAnswer('Who is the leading run scorer?', ctx), /Rohit Sharma.*10/);
      assert.match(buildFallbackMatchAnswer('Which bowler has taken the most wickets?', ctx), /Pat Cummins.*1/);
      assert.match(buildFallbackMatchAnswer('How many overs are remaining?', ctx), /19\.3/);
      assert.match(buildFallbackMatchAnswer('What is the current run rate?', ctx), /20/);
      assert.match(buildFallbackMatchAnswer('Which team has the advantage?', ctx), /not guaranteed/i);
    });

    it('uses mocked LLM with sanitized history and falls back on error', async () => {
      const balls = await seedSampleBalls();
      const ctx = buildMatchContext(matchDoc, balls);

      let capturedBody = null;
      const aiRes = await answerMatchQuestion({
        question: 'How are India doing?',
        matchContext: ctx,
        history: [{ role: 'user', content: 'Previous question' }],
        options: {
          apiKey: 'test-key',
          fetchFn: async (_url, init) => {
            capturedBody = JSON.parse(init.body);
            return {
              ok: true,
              json: async () => ({
                choices: [{ message: { content: 'India are 10/1 after 0.3 overs.' } }],
              }),
            };
          },
        },
      });

      assert.equal(aiRes.source, 'ai');
      assert.match(aiRes.answer, /10\/1/);
      assert.ok(capturedBody.messages.some((m) => m.content === 'Previous question'));

      const fallbackRes = await answerMatchQuestion({
        question: 'How are India doing?',
        matchContext: ctx,
        options: {
          apiKey: 'test-key',
          fetchFn: async () => ({ ok: false, status: 500 }),
        },
      });
      assert.equal(fallbackRes.source, 'fallback');
      assert.match(fallbackRes.answer, /India/);
    });

    it('validates POST /api/matches/:id/ask requests and enforces rate limits', async () => {
      await seedSampleBalls();

      // Empty question -> 400
      const emptyRes = await request(app)
        .post('/api/matches/demo/ask')
        .send({ question: '   ' });
      assert.equal(emptyRes.status, 400);

      // Oversized question -> 400
      const longRes = await request(app)
        .post('/api/matches/demo/ask')
        .send({ question: 'a'.repeat(401) });
      assert.equal(longRes.status, 400);

      // Unknown match -> 404
      const missingRes = await request(app)
        .post('/api/matches/nonexistent-match/ask')
        .send({ question: 'What is the score?' });
      assert.equal(missingRes.status, 404);

      // Valid question -> 200
      const okRes = await request(app)
        .post('/api/matches/demo/ask')
        .send({ question: 'Who is the leading run scorer?' });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.body.matchId, 'demo');
      assert.match(okRes.body.answer, /Rohit Sharma/);
      assert.equal(okRes.body.factsSummary.score, '10/1');
      assert.ok(['ai', 'fallback'].includes(okRes.body.source));

      // Immediate back-to-back request hits cooldown rate limit -> 429
      const rateRes = await request(app)
        .post('/api/matches/demo/ask')
        .send({ question: 'What is the run rate?' });
      assert.equal(rateRes.status, 429);
    });
  });
});
