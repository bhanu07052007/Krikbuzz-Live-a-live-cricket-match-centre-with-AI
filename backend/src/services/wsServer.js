import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import Ball from '../models/Ball.js';
import Prediction from '../models/Prediction.js';
import User from '../models/User.js';
import { env } from '../config/env.js';
import { resolveMatchByIdOrSlug } from '../controllers/matchController.js';
import { computeLiveMatchPrediction } from '../controllers/predictionController.js';
import { processIncomingChatMessage } from '../controllers/chatController.js';
import { serializeBall } from './ballSimulator.js';
import {
  generateAndPersistBallCommentary,
  buildCommentaryContext,
  buildFallbackCommentary,
} from './aiCommentary.js';
import { CommentaryQueue } from './commentaryQueue.js';
import { settleCompletedOvers } from './overPredictionService.js';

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

  const token = url.searchParams.get('token') || '';
  const rawChannels = (url.searchParams.get('channels') || '').toLowerCase();
  const channelList = rawChannels.split(',').map((c) => c.trim()).filter(Boolean);
  const wantsPredictions =
    rawChannels === 'all' || channelList.includes('prediction');
  const wantsCommentary =
    rawChannels === 'all' || channelList.includes('commentary');

  return { matchId, since, token, wantsPredictions, wantsCommentary };
}

/**
 * Verifies an optional JWT token supplied on WebSocket connect.
 * Returns the User doc if valid, or null if missing/invalid.
 */
async function authenticateSocketToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const secret = process.env.JWT_SECRET || env.JWT_SECRET;
    if (!secret) return null;
    const decoded = jwt.verify(token, secret);
    const user = await User.findById(decoded.sub).select('name email role').lean();
    return user || null;
  } catch {
    return null;
  }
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

  // Bounded-concurrency async queue for per-ball AI commentary
  const commentaryQueue = new CommentaryQueue({
    concurrency: env.LLM_COMMENTARY_CONCURRENCY,
    maxQueueSize: env.LLM_COMMENTARY_MAX_QUEUE,
    maxRetries: 1,
    onResult: (commentaryResult) => {
      broadcastCommentary(commentaryResult.matchId, commentaryResult);
    },
    onBackpressure: async (job) => {
      try {
        const ctx = buildCommentaryContext(job.match, job.ball, [job.ball]);
        const fallback = buildFallbackCommentary(ctx);
        broadcastCommentary(job.ball.matchId, {
          matchId: job.ball.matchId,
          seq: job.ball.seq,
          ballId: job.ball.id || null,
          commentary: fallback,
          commentarySource: 'fallback',
          generatedAt: new Date(),
        });
      } catch {
        // Never break live feed on backpressure fallback
      }
    },
  });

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

  /**
   * Broadcasts an approved chat message to all clients subscribed to the match.
   */
  function broadcastChat(matchId, chatMessage) {
    if (!matchId || !chatMessage) return;
    const matchKey = matchId.toLowerCase();
    const clients = matchClients.get(matchKey);
    if (!clients || clients.size === 0) return;

    const payload = {
      type: 'chat',
      matchId: matchKey,
      message: chatMessage,
    };

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(matchKey, client);
        continue;
      }
      safeSend(client.ws, payload);
    }
  }

  /**
   * Broadcasts a live win-probability update to all clients subscribed to the match.
   */
  function broadcastPrediction(matchId, seq, prediction) {
    if (!matchId || !prediction) return;
    const matchKey = matchId.toLowerCase();
    const clients = matchClients.get(matchKey);
    if (!clients || clients.size === 0) return;

    const payload = {
      type: 'prediction',
      matchId: matchKey,
      seq,
      prediction,
    };

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(matchKey, client);
        continue;
      }
      if (!client.wantsPredictions) {
        continue;
      }
      safeSend(client.ws, payload);
    }
  }

  /**
   * Broadcasts asynchronously generated AI commentary linked to a specific ball `seq`.
   */
  function broadcastCommentary(matchId, commentaryPayload) {
    if (!matchId || !commentaryPayload) return;
    const matchKey = matchId.toLowerCase();
    const clients = matchClients.get(matchKey);
    if (!clients || clients.size === 0) return;

    const payload = {
      type: 'commentary',
      matchId: matchKey,
      seq: commentaryPayload.seq,
      ballId: commentaryPayload.ballId,
      commentary: commentaryPayload.commentary,
      commentarySource: commentaryPayload.commentarySource,
      generatedAt: commentaryPayload.generatedAt,
    };

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(matchKey, client);
        continue;
      }
      if (!client.wantsCommentary) {
        continue;
      }
      safeSend(client.ws, payload);
    }
  }

  /**
   * Broadcasts match completion state to all clients subscribed to the match.
   */
  function broadcastMatchCompleted(completionPayload) {
    if (!completionPayload?.matchId) return;
    const matchKey = completionPayload.matchId.toLowerCase();
    const clients = matchClients.get(matchKey);
    if (!clients || clients.size === 0) return;

    const payload = {
      type: 'match_completed',
      ...completionPayload,
      matchId: matchKey,
    };

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(matchKey, client);
        continue;
      }
      safeSend(client.ws, payload);
    }
  }

  const onSimulatorMatchCompleted = (payload) => {
    broadcastMatchCompleted(payload);
  };

  const onDemoCycleStarted = (payload) => {
    if (!payload?.matchId) return;
    const matchKey = payload.matchId.toLowerCase();
    const clients = matchClients.get(matchKey);
    if (!clients || clients.size === 0) return;

    const msg = {
      type: 'demo_cycle_started',
      ...payload,
      matchId: matchKey,
    };

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(matchKey, client);
        continue;
      }
      safeSend(client.ws, msg);
    }
  };

  // Subscribe to simulator events if provided
  const onSimulatorBall = (ball) => {
    broadcastBall(ball);

    // Compute prediction, settle completed overs, and enqueue AI commentary asynchronously
    // so live scoreboard updates are never delayed.
    if (ball?.matchId) {
      resolveMatchByIdOrSlug(ball.matchId)
        .then((match) => {
          if (!match) return;

          // Settle completed over-bucket predictions asynchronously
          if (ball.isLegal && Number(ball.ballInOver) === 6) {
            const cycleFilter = match.cycleStartSeq ? { seq: { $gt: match.cycleStartSeq } } : {};
            Ball.find({
              $or: [{ matchId: match.slug || String(match._id) }, { match: match._id }],
              ...cycleFilter,
            })
              .sort({ seq: 1 })
              .lean()
              .then((allBalls) => settleCompletedOvers(match._id, allBalls))
              .catch(() => {});
          }

          computeLiveMatchPrediction(match)
            .then(async (prediction) => {
              if (!prediction) return;
              try {
                await Prediction.findOneAndUpdate(
                  {
                    match: match._id,
                    innings: prediction.innings,
                    over: prediction.over,
                  },
                  {
                    $set: {
                      ball: ball.id || null,
                      teamAWinProb: prediction.teamAWinProb,
                      teamBWinProb: prediction.teamBWinProb,
                      projectedScore: prediction.projectedScore ?? null,
                      summary: String(prediction.summary || '').slice(0, 400),
                      modelVersion: prediction.modelVersion || 'v1',
                    },
                  },
                  { upsert: true }
                );
              } catch {
                // Never break live prediction broadcast on snapshot persistence error
              }
              broadcastPrediction(ball.matchId, ball.seq, prediction);
            })
            .catch(() => {
              // Never break live ball broadcast on prediction error
            });

          // Enqueue every persisted ball into the bounded-concurrency async commentary queue
          commentaryQueue.enqueue({
            key: `${String(ball.matchId).toLowerCase()}:${ball.seq}`,
            match,
            ball,
            run: () => generateAndPersistBallCommentary(match, ball),
          });
        })
        .catch(() => {
          // Never break live ball broadcast on match lookup error
        });
    }
  };
  if (simulator) {
    simulator.on('ball', onSimulatorBall);
    simulator.on('match_completed', onSimulatorMatchCompleted);
    simulator.on('demo_cycle_started', onDemoCycleStarted);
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

    const { matchId, since, token, wantsPredictions, wantsCommentary } = params;
    let clientKey = matchId;
    const client = {
      ws,
      matchId,
      state: 'replaying',
      lastSentSeq: since,
      buffer: [],
      user: null,
      matchDoc: null,
      wantsPredictions,
      wantsCommentary,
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

    // Handle incoming client messages (e.g. live chat)
    ws.on('message', async (rawData) => {
      try {
        const text = rawData.toString('utf8');
        if (text.length > 4096) {
          safeSend(ws, { type: 'chat_error', error: 'Message payload too large.' });
          return;
        }
        const incoming = JSON.parse(text);
        if (incoming?.type !== 'chat') {
          return;
        }

        if (!client.user) {
          safeSend(ws, {
            type: 'chat_error',
            code: 'UNAUTHORIZED',
            error: 'Authentication required to send chat messages.',
          });
          return;
        }

        if (!client.matchDoc) {
          safeSend(ws, {
            type: 'chat_error',
            code: 'MATCH_NOT_READY',
            error: 'Match room is still initializing. Please try again.',
          });
          return;
        }

        const result = await processIncomingChatMessage({
          match: client.matchDoc,
          user: client.user,
          rawMessage: incoming.text ?? incoming.message,
        });

        if (!result.ok) {
          safeSend(ws, {
            type: 'chat_error',
            code: result.code,
            error: result.error,
          });
          return;
        }

        broadcastChat(clientKey, result.message);
      } catch {
        safeSend(ws, {
          type: 'chat_error',
          code: 'INVALID_PAYLOAD',
          error: 'Invalid WebSocket message format.',
        });
      }
    });

    try {
      const [match, authedUser] = await Promise.all([
        resolveMatchByIdOrSlug(matchId),
        authenticateSocketToken(token),
      ]);
      if (!match) {
        cleanup();
        safeSend(ws, { type: 'error', error: `Match not found: "${matchId}".` });
        ws.close(1008, 'Match not found');
        return;
      }

      client.matchDoc = match;
      client.user = authedUser;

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

      // STEP 5: Transition cleanly to live delivery mode (or notify completed)
      client.state = 'live';
      if (match.status === 'completed') {
        safeSend(ws, {
          type: 'match_completed',
          matchId: canonicalKey,
          matchStatus: 'completed',
          isMatchComplete: true,
          resultSummary: match.resultSummary || '',
        });
      }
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
      simulator.off('match_completed', onSimulatorMatchCompleted);
      simulator.off('demo_cycle_started', onDemoCycleStarted);
    }
    commentaryQueue.clear();
    matchClients.clear();
  });

  return {
    wss,
    broadcastBall,
    broadcastChat,
    broadcastPrediction,
    broadcastCommentary,
    broadcastMatchCompleted,
    getCommentaryStats() {
      return commentaryQueue.getStats();
    },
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
          simulator.off('match_completed', onSimulatorMatchCompleted);
          simulator.off('demo_cycle_started', onDemoCycleStarted);
        }
        commentaryQueue.clear();
        for (const ws of wss.clients) {
          ws.terminate();
        }
        wss.close(() => resolve());
      });
    },
  };
}
