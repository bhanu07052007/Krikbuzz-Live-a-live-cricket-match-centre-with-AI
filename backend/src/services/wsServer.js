import { WebSocketServer, WebSocket } from 'ws';
import Ball from '../models/Ball.js';
import { resolveMatchByIdOrSlug } from '../controllers/matchController.js';
import { serializeBall } from './ballSimulator.js';

// Protect the server from slow/stalled clients accumulating unbounded RAM buffers
const MAX_BUFFERED_BYTES = 1 * 1024 * 1024; // 1 MB
const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Sends a JSON message safely to a WebSocket client.
 * Drops/closes slow clients whose outbound buffer exceeds MAX_BUFFERED_BYTES.
 */
function safeSend(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) {
    return false;
  }

  if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
    ws.terminate();
    return false;
  }

  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    console.error('[WebSocket] Failed to send message:', err.message);
    return false;
  }
}

/**
 * Formats a persisted delivery into the required competition WebSocket contract.
 */
export function formatBallMessage(ball) {
  return {
    type: 'ball',
    seq: ball.seq,
    ball,
  };
}

/**
 * Parses and validates `matchId` and `since` query parameters from `/ws?matchId=<id>&since=<seq>`.
 */
function parseConnectionParams(requestUrl) {
  const url = new URL(requestUrl || '/ws', 'http://localhost');
  const rawMatchId = url.searchParams.get('matchId');
  const rawSince = url.searchParams.get('since');

  if (!rawMatchId || !rawMatchId.trim()) {
    return { error: 'Missing required query parameter: matchId' };
  }

  const matchId = rawMatchId.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,60}$/.test(matchId)) {
    return { error: `Invalid matchId parameter: "${rawMatchId}"` };
  }

  let since = 0;
  if (rawSince !== null && rawSince !== '') {
    if (!/^\d+$/.test(rawSince)) {
      return { error: `Invalid since parameter: "${rawSince}". Must be a non-negative integer.` };
    }
    since = Number(rawSince);
    if (!Number.isSafeInteger(since) || since < 0) {
      return { error: 'Invalid since parameter: out of safe integer range.' };
    }
  }

  return { matchId, since };
}

/**
 * Attaches the WebSocket server to an existing Node HTTP server on path `/ws`.
 *
 * RECONNECTION & REPLAY RACE-CONDITION PREVENTION (Subscribe-and-Buffer):
 *  1. Immediately register the client in `matchClients.get(matchId)` with
 *     `state = 'replaying'`, `buffer = []`, and `lastSentSeq = since`.
 *  2. Query MongoDB for all persisted balls with `seq > since` ordered ascending.
 *  3. Send historical balls with `seq > client.lastSentSeq` and advance `lastSentSeq`.
 *  4. Drain any live balls buffered during the DB query, sorted ascending, skipping
 *     any `seq <= client.lastSentSeq`.
 *  5. Transition client to `state = 'live'`. Future live broadcasts go straight out,
 *     still guarded by `seq > client.lastSentSeq`.
 *
 * Result: strictly ascending, zero duplicates, zero gaps, zero out-of-order deliveries.
 */
export function attachWebSocketServer(httpServer, simulator = null) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
  });

  // Map<string, Set<ClientEntry>>
  const matchClients = new Map();

  function addClient(matchKey, client) {
    if (!matchClients.has(matchKey)) {
      matchClients.set(matchKey, new Set());
    }
    matchClients.get(matchKey).add(client);
  }

  function removeClient(matchKey, client) {
    const clients = matchClients.get(matchKey);
    if (!clients) return;
    clients.delete(client);
    if (clients.size === 0) {
      matchClients.delete(matchKey);
    }
  }

  /**
   * Broadcasts a newly persisted ball ONLY to clients subscribed to its match.
   */
  function broadcastBall(ball) {
    if (!ball || typeof ball.matchId !== 'string' || !Number.isInteger(ball.seq)) {
      return;
    }

    const matchKey = ball.matchId.toLowerCase();
    const clients = matchClients.get(matchKey);
    if (!clients || clients.size === 0) {
      return;
    }

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(matchKey, client);
        continue;
      }

      if (client.state === 'replaying') {
        // Buffer live deliveries arriving while historical replay is running
        client.buffer.push(ball);
        continue;
      }

      if (ball.seq > client.lastSentSeq) {
        const sent = safeSend(client.ws, formatBallMessage(ball));
        if (sent) {
          client.lastSentSeq = ball.seq;
        }
      }
    }
  }

  // Subscribe to simulator events if provided
  const onSimulatorBall = (ball) => broadcastBall(ball);
  if (simulator) {
    simulator.on('ball', onSimulatorBall);
  }

  wss.on('connection', async (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const params = parseConnectionParams(req.url);
    if (params.error) {
      safeSend(ws, { type: 'error', error: params.error });
      ws.close(1008, params.error.slice(0, 120));
      return;
    }

    const { matchId, since } = params;
    let clientKey = matchId;
    const client = {
      ws,
      matchId,
      state: 'replaying',
      lastSentSeq: since,
      buffer: [],
    };

    // STEP 1: Subscribe BEFORE reading MongoDB so no live balls can slip between query & subscribe
    addClient(clientKey, client);

    const cleanup = () => {
      removeClient(clientKey, client);
    };
    ws.on('close', cleanup);
    ws.on('error', (err) => {
      console.error(`[WebSocket:${clientKey}] Socket error:`, err.message);
      cleanup();
    });

    try {
      const match = await resolveMatchByIdOrSlug(matchId);
      if (!match) {
        cleanup();
        safeSend(ws, { type: 'error', error: `Match not found: "${matchId}".` });
        ws.close(1008, 'Match not found');
        return;
      }

      const canonicalKey = (match.slug || String(match._id)).toLowerCase();
      if (canonicalKey !== clientKey) {
        removeClient(clientKey, client);
        clientKey = canonicalKey;
        client.matchId = canonicalKey;
        addClient(clientKey, client);
      }

      // STEP 2: Fetch missed persisted deliveries strictly greater than `since`
      const missedDocs = await Ball.find({
        $or: [{ matchId: canonicalKey }, { match: match._id }],
        seq: { $gt: since },
      })
        .sort({ seq: 1 })
        .lean();

      // Bail out if client disconnected while awaiting MongoDB
      if (ws.readyState !== WebSocket.OPEN) {
        cleanup();
        return;
      }

      // STEP 3: Replay missed historical deliveries in ascending seq order
      for (const doc of missedDocs) {
        const ball = serializeBall(doc);
        if (ball.seq > client.lastSentSeq) {
          const sent = safeSend(ws, formatBallMessage(ball));
          if (!sent) {
            cleanup();
            return;
          }
          client.lastSentSeq = ball.seq;
        }
      }

      // STEP 4: Drain buffered live deliveries that arrived during replay
      while (client.buffer.length > 0 && ws.readyState === WebSocket.OPEN) {
        const buffered = client.buffer.splice(0, client.buffer.length);
        buffered.sort((a, b) => a.seq - b.seq);

        for (const ball of buffered) {
          if (ball.seq > client.lastSentSeq) {
            const sent = safeSend(ws, formatBallMessage(ball));
            if (!sent) {
              cleanup();
              return;
            }
            client.lastSentSeq = ball.seq;
          }
        }
      }

      // STEP 5: Transition cleanly to live delivery mode
      client.state = 'live';
    } catch (error) {
      cleanup();
      console.error(`[WebSocket:${clientKey}] Replay error:`, error.message);
      safeSend(ws, { type: 'error', error: 'Failed to replay match deliveries.' });
      ws.close(1011, 'Internal replay error');
    }
  });

  // Periodic heartbeat to terminate dead connections cleanly
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  wss.on('close', () => {
    clearInterval(heartbeat);
    if (simulator) {
      simulator.off('ball', onSimulatorBall);
    }
    matchClients.clear();
  });

  return {
    wss,
    broadcastBall,
    getClientCount(matchId) {
      if (!matchId) {
        let total = 0;
        for (const set of matchClients.values()) total += set.size;
        return total;
      }
      return matchClients.get(matchId.toLowerCase())?.size || 0;
    },
    close() {
      return new Promise((resolve) => {
        clearInterval(heartbeat);
        if (simulator) {
          simulator.off('ball', onSimulatorBall);
        }
        for (const ws of wss.clients) {
          ws.terminate();
        }
        wss.close(() => resolve());
      });
    },
  };
}
