import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';

// Configure test environment before importing app modules
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_jwt_secret_for_krikbuzz_live_day1_unit_tests';
process.env.JWT_EXPIRES_IN = '1h';

import app from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import User from '../src/models/User.js';
import Match from '../src/models/Match.js';
import Ball from '../src/models/Ball.js';
import Prediction from '../src/models/Prediction.js';
import Chat from '../src/models/Chat.js';
import { protect, authorize } from '../src/middleware/authMiddleware.js';
import { errorHandler } from '../src/middleware/errorHandler.js';

let mongoServer;

describe('Krikbuzz Live - Day 1 Backend & Auth Test Suite', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    const uri = mongoServer.getUri();
    await connectDB(uri);
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Prediction.deleteMany({}),
      Chat.deleteMany({}),
    ]);
  });

  after(async () => {
    await disconnectDB();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  describe('Health Endpoint', () => {
    it('GET /api/health returns { status: "ok" }', async () => {
      const res = await request(app).get('/api/health');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { status: 'ok' });
    });

    it('returns 404 JSON for unknown routes', async () => {
      const res = await request(app).get('/api/does-not-exist');
      assert.equal(res.status, 404);
      assert.ok(res.body.error);
    });
  });

  describe('POST /api/auth/signup', () => {
    it('registers a new user, hashes password, and enforces fan role', async () => {
      const res = await request(app).post('/api/auth/signup').send({
        name: 'Bhanu Test',
        email: 'Bhanu@Example.com',
        password: 'StrongPassword123',
        role: 'admin', // Attempted privilege escalation should be ignored
      });

      assert.equal(res.status, 201);
      assert.ok(res.body.token, 'Expected JWT token in response');
      assert.ok(res.body.user, 'Expected user object in response');
      assert.equal(res.body.user.email, 'bhanu@example.com');
      assert.equal(res.body.user.name, 'Bhanu Test');
      assert.equal(res.body.user.role, 'fan');
      assert.equal(res.body.user.password, undefined, 'Password must never be exposed');

      // Verify password is stored as a bcrypt hash, not plaintext
      const storedUser = await User.findOne({ email: 'bhanu@example.com' }).select('+password');
      assert.ok(storedUser.password.startsWith('$2'));
      assert.notEqual(storedUser.password, 'StrongPassword123');
    });

    it('rejects duplicate email registration with 409', async () => {
      const payload = {
        name: 'First User',
        email: 'duplicate@example.com',
        password: 'StrongPassword123',
      };

      const first = await request(app).post('/api/auth/signup').send(payload);
      assert.equal(first.status, 201);

      const second = await request(app).post('/api/auth/signup').send({
        ...payload,
        name: 'Second User',
        email: 'DUPLICATE@example.com',
      });
      assert.equal(second.status, 409);
      assert.match(second.body.error, /already exists/i);
    });

    it('rejects invalid email with 400', async () => {
      const res = await request(app).post('/api/auth/signup').send({
        name: 'Test User',
        email: 'not-an-email',
        password: 'StrongPassword123',
      });
      assert.equal(res.status, 400);
      assert.ok(res.body.details);
    });

    it('rejects missing required fields with 400', async () => {
      const res = await request(app).post('/api/auth/signup').send({
        email: 'missing@example.com',
      });
      assert.equal(res.status, 400);
      assert.ok(Array.isArray(res.body.details));
      assert.ok(res.body.details.length >= 2);
    });

    it('rejects short password (< 8 chars) with 400', async () => {
      const res = await request(app).post('/api/auth/signup').send({
        name: 'Short Pass',
        email: 'short@example.com',
        password: '123',
      });
      assert.equal(res.status, 400);
    });
  });

  describe('POST /api/auth/login', () => {
    beforeEach(async () => {
      await User.create({
        name: 'Login User',
        email: 'login@example.com',
        password: 'CorrectPassword123',
        role: 'fan',
      });
    });

    it('logs in with valid credentials and matches exact contract', async () => {
      const res = await request(app).post('/api/auth/login').send({
        email: 'login@example.com',
        password: 'CorrectPassword123',
      });

      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body).sort(), ['token', 'user']);
      assert.equal(res.body.user.email, 'login@example.com');
      assert.equal(res.body.user.password, undefined);
    });

    it('rejects incorrect password with generic 401 message', async () => {
      const res = await request(app).post('/api/auth/login').send({
        email: 'login@example.com',
        password: 'WrongPassword123',
      });
      assert.equal(res.status, 401);
      assert.equal(res.body.error, 'Invalid email or password');
    });

    it('rejects non-existent email with the same generic 401 message', async () => {
      const res = await request(app).post('/api/auth/login').send({
        email: 'ghost@example.com',
        password: 'AnyPassword123',
      });
      assert.equal(res.status, 401);
      assert.equal(res.body.error, 'Invalid email or password');
    });

    it('rejects invalid email and missing fields with 400', async () => {
      const badEmail = await request(app).post('/api/auth/login').send({
        email: 'invalid-email',
        password: 'CorrectPassword123',
      });
      assert.equal(badEmail.status, 400);

      const missing = await request(app).post('/api/auth/login').send({});
      assert.equal(missing.status, 400);
    });
  });

  describe('JWT Validation & Fan/Admin Authorization Middleware', () => {
    // Dedicated test-only Express app to exercise protect/authorize middleware
    // without adding Day 2 domain endpoints to the production app.
    const rbacApp = express();
    rbacApp.use(express.json());
    rbacApp.get('/test/protected', protect, (req, res) => {
      res.json({ userId: req.user._id, role: req.user.role });
    });
    rbacApp.get('/test/admin-only', protect, authorize('admin'), (req, res) => {
      res.json({ ok: true, role: req.user.role });
    });
    rbacApp.use(errorHandler);

    it('rejects missing, malformed, and expired JWTs with 401', async () => {
      const missingRes = await request(rbacApp).get('/test/protected');
      assert.equal(missingRes.status, 401);

      const malformedRes = await request(rbacApp)
        .get('/test/protected')
        .set('Authorization', 'Bearer not.a.valid.jwt');
      assert.equal(malformedRes.status, 401);

      const expiredToken = jwt.sign(
        { sub: '507f1f77bcf86cd799439011', role: 'fan' },
        process.env.JWT_SECRET,
        { expiresIn: '-10s' }
      );
      const expiredRes = await request(rbacApp)
        .get('/test/protected')
        .set('Authorization', `Bearer ${expiredToken}`);
      assert.equal(expiredRes.status, 401);
      assert.match(expiredRes.body.error, /expired/i);
    });

    it('allows fan on protected route but blocks fan from admin route (403)', async () => {
      const signupRes = await request(app).post('/api/auth/signup').send({
        name: 'Regular Fan',
        email: 'fan@example.com',
        password: 'FanPassword123',
      });
      const fanToken = signupRes.body.token;

      const protectedRes = await request(rbacApp)
        .get('/test/protected')
        .set('Authorization', `Bearer ${fanToken}`);
      assert.equal(protectedRes.status, 200);
      assert.equal(protectedRes.body.role, 'fan');

      const adminRes = await request(rbacApp)
        .get('/test/admin-only')
        .set('Authorization', `Bearer ${fanToken}`);
      assert.equal(adminRes.status, 403);
    });

    it('allows admin on admin-only route (200)', async () => {
      const adminUser = await User.create({
        name: 'Match Admin',
        email: 'admin@example.com',
        password: 'AdminPassword123',
        role: 'admin',
      });

      const loginRes = await request(app).post('/api/auth/login').send({
        email: adminUser.email,
        password: 'AdminPassword123',
      });
      const adminToken = loginRes.body.token;

      const adminRes = await request(rbacApp)
        .get('/test/admin-only')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(adminRes.status, 200);
      assert.equal(adminRes.body.ok, true);
    });
  });

  describe('Database Schema Relationships & Constraints', () => {
    it('creates Match, Ball, Prediction, and Chat documents with enforced constraints', async () => {
      const admin = await User.create({
        name: 'Scorer',
        email: 'scorer@example.com',
        password: 'ScorerPassword123',
        role: 'admin',
      });

      const match = await Match.create({
        title: 'IND vs AUS - 1st T20I',
        format: 'T20',
        status: 'live',
        teamA: { name: 'India', shortName: 'IND', score: 0, wickets: 0, overs: 0 },
        teamB: { name: 'Australia', shortName: 'AUS', score: 0, wickets: 0, overs: 0 },
        venue: 'Wankhede Stadium, Mumbai',
        startTime: new Date(),
        createdBy: admin._id,
      });

      const ball = await Ball.create({
        match: match._id,
        innings: 1,
        over: 0,
        ballNumber: 1,
        striker: 'Rohit Sharma',
        bowler: 'Mitchell Starc',
        runs: 4,
        commentary: 'Crisp cover drive through extra cover for four!',
        totalScoreAfterBall: 4,
        wicketsAfterBall: 0,
        recordedBy: admin._id,
      });

      // Duplicate delivery in same match/innings/over/ballNumber must fail unique index
      await assert.rejects(
        () =>
          Ball.create({
            match: match._id,
            innings: 1,
            over: 0,
            ballNumber: 1,
            striker: 'Rohit Sharma',
            bowler: 'Mitchell Starc',
            runs: 0,
            commentary: 'Duplicate delivery attempt',
            totalScoreAfterBall: 4,
            wicketsAfterBall: 0,
          }),
        (err) => err.code === 11000
      );

      // Valid Prediction
      const prediction = await Prediction.create({
        match: match._id,
        ball: ball._id,
        innings: 1,
        over: 0,
        teamAWinProb: 54.5,
        teamBWinProb: 45.5,
        projectedScore: 185,
        summary: 'Strong start by India in the powerplay.',
      });
      assert.ok(prediction._id);

      // Invalid Prediction sum > 100 must fail validation
      await assert.rejects(
        () =>
          Prediction.create({
            match: match._id,
            innings: 1,
            over: 1,
            teamAWinProb: 70,
            teamBWinProb: 50,
          }),
        (err) => err.name === 'ValidationError'
      );

      // Chat message
      const chat = await Chat.create({
        match: match._id,
        user: admin._id,
        message: 'What a shot to start the innings!',
      });
      assert.ok(chat._id);
    });
  });

  describe('Database Connection Failure Handling', () => {
    it('throws a clear error when URI is missing', async () => {
      await assert.rejects(() => connectDB(''), /not configured/i);
    });

    it('rejects cleanly when connecting to an unreachable MongoDB URI', async () => {
      await disconnectDB();
      await assert.rejects(() =>
        connectDB('mongodb://127.0.0.1:27099/unreachable_test_db', {
          serverSelectionTimeoutMS: 500,
        })
      );
      // Reconnect back to the in-memory test DB cleanly
      await connectDB(mongoServer.getUri());
    });
  });
});
