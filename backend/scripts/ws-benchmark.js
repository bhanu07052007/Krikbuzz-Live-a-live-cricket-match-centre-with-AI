import http from 'node:http';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { createApp } from '../src/app.js';
import { BallSimulator } from '../src/services/ballSimulator.js';
import { attachWebSocketServer } from '../src/services/wsServer.js';

const CLIENT_COUNT = 50;
const TOTAL_BALLS = 12;
const RECONNECT_CLIENT_INDICES = new Set([0, 5, 10, 15, 20, 25, 30, 35, 40, 45]);
const DISCONNECT_AFTER_BALL = 4;
const RECONNECT_AFTER_BALL = 8;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function connectClient(url, state) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.on('open', () => resolve(ws));
    ws.on('error', (err) => reject(err));
    ws.on('message', (raw) => {
      const receivedAt = performance.now();
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (payload.type !== 'ball' || typeof payload.seq !== 'number') return;

      const seq = payload.seq;
      if (state.seen.has(seq)) {
        state.duplicates += 1;
        return;
      }
      if (state.lastSeq !== null && seq < state.lastSeq) {
        state.outOfOrder += 1;
      }
      state.seen.add(seq);
      state.received.push(seq);
      state.lastSeq = seq;

      // Measure live broadcast latency only for balls broadcast while client was connected
      if (state.broadcastTimes.has(seq) && !state.replayedSeqs.has(seq)) {
        const latencyMs = receivedAt - state.broadcastTimes.get(seq);
        state.latencies.push(latencyMs);
      }
    });
  });
}

async function main() {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'ws_benchmark_secret_2026_very_long';

  const mongoServer = await MongoMemoryServer.create();
  await connectDB(mongoServer.getUri());

  const app = createApp();
  const server = http.createServer(app);
  const simulator = new BallSimulator({ matchId: 'demo', intervalMs: 5000 });
  await simulator.initialize();
  const wsManager = attachWebSocketServer(server, simulator);

  const broadcastTimes = new Map();
  simulator.on('ball', (ball) => {
    broadcastTimes.set(ball.seq, performance.now());
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseWsUrl = `ws://127.0.0.1:${port}/ws`;

  const clients = Array.from({ length: CLIENT_COUNT }, (_, id) => ({
    id,
    ws: null,
    seen: new Set(),
    received: [],
    lastSeq: 0,
    duplicates: 0,
    outOfOrder: 0,
    latencies: [],
    broadcastTimes,
    replayedSeqs: new Set(),
    disconnectedAtSeq: null,
  }));

  await Promise.all(
    clients.map((c) => connectClient(`${baseWsUrl}?matchId=demo&since=0`, c))
  );

  const expectedSeqs = [];
  for (let i = 1; i <= TOTAL_BALLS; i += 1) {
    // Disconnect subset before ball 5 to test missed-ball replay
    if (i === DISCONNECT_AFTER_BALL + 1) {
      for (const idx of RECONNECT_CLIENT_INDICES) {
        const c = clients[idx];
        c.disconnectedAtSeq = c.lastSeq;
        c.ws.close();
      }
      await sleep(80);
    }

    const ball = await simulator.generateAndPersistBall();
    expectedSeqs.push(ball.seq);

    // Record which seqs were missed during disconnection
    if (i > DISCONNECT_AFTER_BALL && i <= RECONNECT_AFTER_BALL) {
      for (const idx of RECONNECT_CLIENT_INDICES) {
        clients[idx].replayedSeqs.add(ball.seq);
      }
    }

    await sleep(60);

    // Reconnect subset after ball 8 using last received seq
    if (i === RECONNECT_AFTER_BALL) {
      await Promise.all(
        [...RECONNECT_CLIENT_INDICES].map((idx) => {
          const c = clients[idx];
          return connectClient(`${baseWsUrl}?matchId=demo&since=${c.disconnectedAtSeq}`, c);
        })
      );
      await sleep(150);
    }
  }

  // Wait for final deliveries to drain
  await sleep(300);

  let totalReceived = 0;
  let totalMissing = 0;
  let totalDuplicates = 0;
  let totalOutOfOrder = 0;
  let reconnectPassed = 0;
  const allLatencies = [];

  for (const c of clients) {
    totalReceived += c.received.length;
    totalDuplicates += c.duplicates;
    totalOutOfOrder += c.outOfOrder;
    const missing = expectedSeqs.filter((s) => !c.seen.has(s));
    totalMissing += missing.length;
    if (RECONNECT_CLIENT_INDICES.has(c.id) && missing.length === 0 && c.duplicates === 0 && c.outOfOrder === 0) {
      reconnectPassed += 1;
    }
    allLatencies.push(...c.latencies);
    try {
      c.ws.close();
    } catch {
      // ignore
    }
  }

  allLatencies.sort((a, b) => a - b);
  const avgLatencyMs =
    allLatencies.length > 0
      ? allLatencies.reduce((a, b) => a + b, 0) / allLatencies.length
      : 0;
  const maxLatencyMs = allLatencies.length > 0 ? allLatencies[allLatencies.length - 1] : 0;
  const p95LatencyMs = percentile(allLatencies, 95);

  const report = {
    clientsConnected: CLIENT_COUNT,
    ballsBroadcast: expectedSeqs.length,
    expectedTotalEvents: CLIENT_COUNT * expectedSeqs.length,
    totalEventsReceived: totalReceived,
    missingEvents: totalMissing,
    duplicateEvents: totalDuplicates,
    outOfOrderEvents: totalOutOfOrder,
    avgLatencyMs: Number(avgLatencyMs.toFixed(2)),
    maxLatencyMs: Number(maxLatencyMs.toFixed(2)),
    p95LatencyMs: Number(p95LatencyMs.toFixed(2)),
    reconnectedClients: RECONNECT_CLIENT_INDICES.size,
    reconnectedClientsWithExactReplay: reconnectPassed,
    passed:
      totalMissing === 0 &&
      totalDuplicates === 0 &&
      totalOutOfOrder === 0 &&
      maxLatencyMs < 1000 &&
      reconnectPassed === RECONNECT_CLIENT_INDICES.size,
  };

  console.log(JSON.stringify(report, null, 2));

  simulator.stop();
  await wsManager.close();
  await new Promise((resolve) => server.close(resolve));
  await disconnectDB();
  await mongoServer.stop();

  process.exit(report.passed ? 0 : 1);
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
