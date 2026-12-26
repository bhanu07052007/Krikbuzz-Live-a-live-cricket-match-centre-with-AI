# Krikbuzz Live — System Architecture Documentation

This document provides the complete technical architecture of **Krikbuzz Live**, covering the frontend, backend, REST and WebSocket communication, MongoDB Atlas schema design, internal match simulator, AI pipelines, prediction engine, chat moderation, authentication, overall data flow, and Render production deployment.

---

## Table of Contents

- [High-Level System Architecture Diagram](#high-level-system-architecture-diagram)
- [Frontend Architecture](#frontend-architecture)
- [Backend Architecture](#backend-architecture)
- [REST API Communication](#rest-api-communication)
- [WebSocket Communication and Reconnection](#websocket-communication-and-reconnection)
- [MongoDB Atlas and Database Models](#mongodb-atlas-and-database-models)
- [Internal Cricket Match Simulator](#internal-cricket-match-simulator)
- [AI Commentary Pipeline](#ai-commentary-pipeline)
- [Ask the Match Service](#ask-the-match-service)
- [Prediction and Win-Probability System](#prediction-and-win-probability-system)
- [Fan Chat and Moderation](#fan-chat-and-moderation)
- [Authentication and Authorization](#authentication-and-authorization)
- [Overall Application Data Flow](#overall-application-data-flow)
- [Render Production Deployment Architecture](#render-production-deployment-architecture)

---

## High-Level System Architecture Diagram

```mermaid
flowchart LR
    subgraph Client["Frontend - Render Static Site"]
        UI["React 18 + Vite UI"]
    end

    subgraph Server["Backend - Render Web Service"]
        API["Express 5 REST API"]
        WS["WebSocket Server"]
        SIM["Internal Ball Simulator"]
        PRED["Win Probability and Predictions"]
        MOD["Chat Moderation and Rate Limiter"]
        CQ["Commentary Queue"]
        ASK["Ask the Match Service"]
        LLM["LLM Client with Circuit Breaker"]
    end

    subgraph Data["Persistence"]
        DB[("MongoDB Atlas")]
    end

    subgraph External["Optional AI Provider"]
        GEMINI["OpenAI-Compatible LLM API"]
    end

    UI -->|"HTTPS REST"| API
    UI <-->|"WSS Live Stream"| WS
    SIM -->|"Persist Ball and seq"| DB
    SIM -->|"Broadcast Ball"| WS
    API <-->|"Read and Write"| DB
    WS -->|"Missed-Ball Replay"| DB
    API --> MOD
    MOD -.->|"Optional Moderation"| LLM
    API --> PRED
    WS --> PRED
    PRED --> DB
    WS --> CQ
    CQ --> LLM
    API --> ASK
    ASK --> DB
    ASK -.->|"Optional Grounded Answer"| LLM
    LLM -.->|"HTTPS when API key set"| GEMINI
```

---

## Frontend Architecture

The frontend is a mobile-first single-page application built with **React 18**, **JavaScript (ES Modules)**, **Vite 6**, and custom responsive CSS.

### Core Structure
- **`frontend/src/main.jsx`**: React root entry point.
- **`frontend/src/App.jsx`**: Top-level orchestrator that manages:
  - Active match selection (`demo` by default).
  - Initial REST hydration for matches, win probability, chat history, global leaderboard, and the authenticated user's prediction.
  - WebSocket lifecycle, deduplication (`seenSeqsRef`, `seenChatIdsRef`), sequence tracking (`lastSeqRef`), and automatic exponential-backoff reconnection.
  - Authentication state persistence in `localStorage` (`krikbuzz_auth_token`, `krikbuzz_auth_user`) and automatic session expiry handling on HTTP `401`.
  - Derived scoreboard state via `computeInningsScore()` from ordered persisted deliveries.
- **`frontend/src/utils/score.js`**: Client-side score calculation and ball chip/badge formatting helpers.
- **`frontend/src/components/`**:
  - `AuthBar.jsx`: Signup, login, and logout controls.
  - `PredictionPanel.jsx`: Live win-probability display, recent over history, and match-winner prediction submission.
  - `AskMatchPanel.jsx`: Match-grounded Q&A interface with session-only React state history (resets on page refresh or match switch).
  - `LiveChatPanel.jsx`: Real-time moderated fan chat panel.
  - `LeaderboardPanel.jsx`: Global fan rankings table.

### Environment & Dev Proxy
- In **local development**, `frontend/vite.config.js` proxies `/api` and `/ws` requests to `http://localhost:5000`.
- In **production**, the frontend reads `VITE_API_BASE_URL` for REST calls and `VITE_WS_URL` for WebSocket connections (trailing slashes are stripped automatically).

---

## Backend Architecture

The backend is a **Node.js (`>=20.0.0`)** service using **Express 5**, `ws`, and **Mongoose 9**.

### Startup & Shutdown (`backend/src/server.js`)
1. Validates required environment variables via `validateEnv()` (`backend/src/config/env.js`).
2. Connects to MongoDB Atlas via `connectDB(env.MONGODB_URI)` (`backend/src/config/db.js`).
3. Creates the Node HTTP server wrapping the Express app factory (`createApp()` in `backend/src/app.js`).
4. Attaches the WebSocket server on `/ws` (`attachWebSocketServer(server, ballSimulator)`) and stores the manager on `app.locals.wsManager`.
5. Starts listening on `env.PORT` and, when `SIMULATOR_ENABLED=true`, starts `ballSimulator`.
6. Registers `SIGINT` and `SIGTERM` handlers to stop the simulator, close WebSocket connections, close the HTTP server, and disconnect from MongoDB cleanly.

### Express Application Pipeline (`backend/src/app.js`)
Exporting `createApp()` separately from `server.js` allows integration tests to mount the app without opening a TCP port. Middleware executes in order:
1. `helmet()` for HTTP security headers.
2. `cors({ origin: env.CORS_ORIGIN, credentials: true })`.
3. `express.json({ limit: '10kb' })` to cap incoming JSON payloads.
4. Feature routers mounted under `/api`:
   - `/api/health` → `healthRoutes.js`
   - `/api/auth` → `authRoutes.js`
   - `/api/matches` → `matchRoutes.js`, `predictionRoutes.js`, `chatRoutes.js`, `askRoutes.js`
   - `/api/leaderboard` → `leaderboardRoutes.js`
5. `notFoundHandler` for unmatched routes.
6. Centralized `errorHandler` for consistent JSON error responses.

### Layered Organization
- **`controllers/`**: HTTP request/response handling (`ask`, `auth`, `chat`, `health`, `leaderboard`, `match`, `prediction`).
- **`middleware/`**: JWT authentication (`protect`), role guard (`authorize`), validation (`validate.js`), and centralized error handling (`errorHandler.js`).
- **`models/`**: 9 Mongoose schemas defining collections, validation, and indexes.
- **`services/`**: Core domain logic including `ballSimulator.js`, `wsServer.js`, `scoreCalculator.js`, `matchState.js`, `winProbability.js`, `overPredictionService.js`, `leaderboardService.js`, `chatModeration.js`, `chatRateLimiter.js`, `commentaryQueue.js`, `aiCommentary.js`, `askMatchService.js`, and `llmClient.js`.
- **`utils/`**: `asyncHandler.js` and `generateToken.js`.

---

## REST API Communication

All JSON request bodies are limited to `10kb` (`express.json({ limit: '10kb' })`). Protected routes require `Authorization: Bearer <token>`.

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | Liveness check returning `{ "status": "ok" }` |
| `POST` | `/api/auth/signup` | Public | Register a new `fan` user (email normalized, password min 8 chars) |
| `POST` | `/api/auth/login` | Public | Authenticate user and return `{ token, user }` |
| `GET` | `/api/matches` | Public | List matches with computed scoreboard stats |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | Fetch deliveries strictly after `seq` |
| `POST` | `/api/matches/:id/simulate` | Admin | Trigger one simulated delivery immediately |
| `GET` | `/api/matches/:id/prediction` | Public | Live heuristic win probability and recent snapshots |
| `POST` | `/api/matches/:id/predictions` | Auth | Submit over-bucket prediction (`{ innings, over, bucket }`) |
| `GET` | `/api/matches/:id/predictions/me` | Auth | Current user's match-winner prediction |
| `POST` | `/api/matches/:id/predictions/user` | Auth | Submit match-winner prediction (`{ predictedWinner }`) |
| `POST` | `/api/matches/:id/predictions/settle` | Admin | Idempotently settle predictions for a match |
| `GET` | `/api/matches/:id/leaderboard` | Public | Match-scoped leaderboard |
| `GET` | `/api/leaderboard` | Public | Global leaderboard |
| `GET` | `/api/matches/:id/chat` | Public | Fetch recent approved chat messages |
| `POST` | `/api/matches/:id/chat` | Auth | Send moderated chat message (rate-limited: 5 msgs / 10s; HTTP `422` if rejected, `429` if limited) |
| `POST` | `/api/matches/:id/ask` | Public | Match-grounded Q&A (`{ question, history? }` → `{ answer, source, factsSummary }`, rate-limited: 8 / 30s, `800 ms` min cooldown) |

---

## WebSocket Communication and Reconnection

The WebSocket server (`backend/src/services/wsServer.js`) uses the `ws` library attached to the same HTTP server on path `/ws`.

### Connection Endpoint & Parameters
```text
/ws?matchId=<id>&since=<seq>&channels=all[&token=<jwt>]
```

- `matchId` *(required)*: Lowercase alphanumeric match identifier matching `^[a-z0-9_-]{1,60}$` (e.g., `demo`).
- `since` *(optional, default `0`)*: Non-negative safe integer representing the last received sequence number for missed-ball replay.
- `channels` *(optional)*: Pass `all` (used by the frontend) or comma-separated `prediction`, `commentary`.
- `token` *(optional)*: JWT verified on connect via `User.findById(decoded.sub).select('name email role')` for authenticated socket identity.

### Subscribe-and-Buffer Replay Protocol
To guarantee strictly ascending, duplicate-free, gap-free delivery even when live balls arrive during a reconnect:
1. On connect, the client is immediately registered in `matchClients.get(matchId)` with `state = 'replaying'`, an empty `buffer`, and `lastSentSeq = since`.
2. MongoDB is queried for all persisted `Ball` documents with `seq > since`, sorted ascending.
3. Historical deliveries with `seq > client.lastSentSeq` are sent first, advancing `lastSentSeq`, while any concurrent live broadcasts are appended to the client's buffer.
4. Buffered deliveries are sorted ascending and flushed, skipping any with `seq <= client.lastSentSeq`.
5. The client transitions to `state = 'live'`. Future live events stream directly, still guarded by `seq > client.lastSentSeq`.

### Client Reconnection & Server Safeguards
- **Frontend auto-reconnect:** Uses exponential backoff starting at `1s`, doubling per attempt up to an `8s` cap (`Math.min(1000 * 2 ** attempt, 8000)`), always passing `lastSeqRef.current` as `since`.
- **Auth token changes:** Logging in or out reconnects with `lastSeqRef.current` so the live ball feed is never wiped.
- **Heartbeat:** Server pings connected clients every `30s` (`HEARTBEAT_INTERVAL_MS = 30_000`).
- **Slow-client protection:** `safeSend()` terminates any connection whose `bufferedAmount` exceeds `1 MB` (`MAX_BUFFERED_BYTES = 1 * 1024 * 1024`) to prevent unbounded server memory growth.

### Server-to-Client Message Types
`ball` • `commentary` • `prediction` • `demo_cycle_started` • `match_completed` • `chat` • `chat_error` • `error`

---

## MongoDB Atlas and Database Models

Mongoose connects using `MONGODB_URI` (`backend/src/config/db.js`). The database schema consists of **9 Mongoose models** in `backend/src/models/`:

| Model (File) | Purpose | Key Indexes / Constraints |
| :--- | :--- | :--- |
| `Match` (`Match.js`) | Match metadata, teams, status (`upcoming`, `live`, `completed`, `abandoned`), toss, `currentInnings`, `demoCycle`, `cycleStartSeq` | `{ status: 1, startTime: -1 }`; unique partial `{ slug: 1 }` |
| `Ball` (`Ball.js`) | Every delivery with `seq`, `cycle`, `innings`, `over`, `ballNumber`, runs, extras, wickets, commentary, `commentarySource` | Unique `{ match: 1, cycle: 1, innings: 1, over: 1, ballNumber: 1 }`; unique partial `{ matchId: 1, seq: 1 }`; `{ match: 1, createdAt: -1 }` |
| `Counter` (`Counter.js`) | Atomic per-match sequence generator (`_id: "ball:<matchId>"`, `$inc: { seq: 1 }`) | `_id` primary key |
| `User` (`User.js`) | User accounts with `name`, `email`, bcrypt-hashed `password` (`select: false`), `role` (`fan` / `admin`) | Unique `{ email: 1 }` |
| `Chat` (`Chat.js`) | Match-scoped fan chat messages with moderation status, reason, and source (`rules`, `ai`, `fallback`) | `{ match: 1, createdAt: -1 }` |
| `Prediction` (`Prediction.js`) | System win-probability snapshots per innings/over (`teamAWinProb + teamBWinProb <= 100.01`) | `{ match: 1, innings: 1, over: 1, createdAt: -1 }` |
| `UserPrediction` (`UserPrediction.js`) | Individual user match-winner picks (`teamA` / `teamB`), status, points, `scored` guard | Unique `{ match: 1, user: 1 }` |
| `OverPrediction` (`OverPrediction.js`) | Per-user, per-over run-bucket picks (`0-5`, `6-10`, `11+`), actual runs/bucket, points, `scored` guard | Unique `{ match: 1, user: 1, innings: 1, over: 1 }` |
| `Leaderboard` (`Leaderboard.js`) | Aggregated per-user stats (`totalPredictions`, `correctPredictions`, `score`, `accuracy`) | Unique `{ user: 1 }`; `{ score: -1, correctPredictions: -1, accuracy: -1, updatedAt: 1 }` |

---

## Internal Cricket Match Simulator

The simulator (`backend/src/services/ballSimulator.js`) is the single source of truth for delivery outcomes, legality, extras, wickets, and sequencing. It has **zero dependency on external cricket APIs or AI services**. See [`docs/BALL_SIMULATOR.md`](docs/BALL_SIMULATOR.md) for probability tables and runtime options.

### Delivery Generation Flow
1. Loads persisted deliveries for the active match ordered by `seq` and computes the current innings state using `scoreCalculator.js`.
2. Samples an outcome from normalized weights configured via `SIMULATOR_OUTCOME_WEIGHTS` (`balanced`, `high-scoring`, `bowling-friendly`, or a custom JSON map).
3. Applies cricket rules:
   - **Legal deliveries:** `dot`, `single`, `double`, `triple`, `four`, `six`, `wicket`, `bye`, `leg-bye` advance `legalBalls` and the over counter.
   - **Illegal deliveries:** `wide`, `no-ball` add extras without advancing `legalBalls`.
4. Allocates a strictly increasing monotonic sequence number using `Counter.findOneAndUpdate({ _id: "ball:<matchId>" }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' })`.
5. Persists the `Ball` document and updates the `Match` snapshot **before** emitting any WebSocket event.
6. When `DEMO_AUTO_CYCLE=true`, after a completed match waits for `DEMO_CYCLE_COOLDOWN_MS` and starts a new cycle while keeping historical `Ball` documents and monotonic `seq` intact, emitting `demo_cycle_started`.

---

## AI Commentary Pipeline

### Shared `LLMClient` (`backend/src/services/llmClient.js`)
- Works with any OpenAI-compatible Chat Completions endpoint (configured for Google Gemini in `render.yaml`).
- Uses Node 20's built-in `fetch` with centralized `AbortController` timeouts (`LLM_TIMEOUT_MS`).
- Implements a **circuit breaker** (`LLM_CIRCUIT_BREAKER_THRESHOLD`, `LLM_CIRCUIT_BREAKER_COOLDOWN_MS`) that opens immediately on auth (`401`/`403`), rate-limit (`429`), or temporary `503` errors, or after consecutive failures reach the threshold. Respects `Retry-After` capped at 5 minutes.
- Redacts API keys and Bearer tokens (`AIza...`, `AQ....`, `sk-...`, `Bearer ...`) from logged error snippets.

### Bounded-Concurrency Queue (`commentaryQueue.js` & `aiCommentary.js`)
- Live ball broadcasts are **never blocked** by LLM latency.
- After a ball is persisted and broadcast, `wsServer.js` enqueues a commentary job into `CommentaryQueue`:
  - Bounded concurrency (`LLM_COMMENTARY_CONCURRENCY`, default `2`).
  - Maximum queue size (`LLM_COMMENTARY_MAX_QUEUE`, default `50`) with backpressure fallback.
  - Retry support (`maxRetries: 1`).
  - Deduplication keyed by `matchId:seq`.
- Supports generating commentary for every ball (`LLM_COMMENTARY_EVENTS_ONLY=false`, default) or key events only (`true`).
- When commentary completes, a `commentary` WebSocket message updates that specific ball row in place and honestly labels its source as **`AI`** (`commentarySource: 'ai'`) or **`CONTEXT`** (deterministic fallback on missing key, backpressure, or open circuit).

---

## Ask the Match Service

The Q&A pipeline (`backend/src/controllers/askController.js`, `backend/src/services/askMatchService.js`, `frontend/src/components/AskMatchPanel.jsx`) answers natural-language questions strictly grounded in persisted MongoDB data for the active match cycle (`seq > cycleStartSeq`).

- **Input validation:** Questions must be non-empty strings between `1` and `400` characters.
- **Rate limiting:** Reuses `ChatRateLimiter` with an in-memory sliding window of **8 questions per 30 seconds** and a **`800 ms` minimum cooldown** per authenticated user ID or client IP (HTTP `429`).
- **Response payload:** `{ matchId, question, answer, source, factsSummary, timestamp }`.
- **Stateless server history:** Conversation history is **not** stored in MongoDB. The frontend keeps recent messages in React component state (cleared on refresh or match switch) and sends up to the last 6 messages as optional context.
- **Graceful fallback:** When the LLM is disabled, unconfigured, or circuit-open, deterministic grounded answers are returned directly from `matchContext`.

---

## Prediction and Win-Probability System

1. **Live Win Probability (`winProbability.js`, `matchState.js`):**
   - Uses a transparent logistic heuristic (`v1-transparent-logistic`) based on score, wickets remaining, balls remaining, run rate, required run rate, and format benchmarks.
   - `normalizePair()` guarantees `teamAWinProb + teamBWinProb` always equals exactly `100.0`.
   - Persists per-over snapshots to the `Prediction` collection and emits `prediction` events over WebSockets.
2. **Match-Winner Predictions (`UserPrediction`):**
   - Available in the UI (`PredictionPanel.jsx`) and via `POST /api/matches/:id/predictions/user`.
   - Enforced at one pick per user per match by the unique `{ match: 1, user: 1 }` index.
   - Settled idempotently by admins (`POST /api/matches/:id/predictions/settle`) or on match completion.
3. **Over-Bucket Predictions (`OverPrediction`, `overPredictionService.js`):**
   - Available via REST API: `POST /api/matches/:id/predictions` accepting `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`).
   - Locked as soon as the first delivery of that over is bowled (`hasOverStarted()`).
   - Scoring rules: **Exact match = 10 pts**, **Adjacent bucket = 3 pts**, **Miss = 0 pts**.
   - Settled automatically when an over completes (`settleCompletedOvers()`) using an atomic `{ _id, scored: false }` guard to prevent double scoring.
   - *Note:* The current frontend UI exposes match-winner predictions; over-bucket predictions are available via the REST API.
4. **Leaderboards (`Leaderboard`, `leaderboardService.js`):**
   - Provides global (`GET /api/leaderboard`) and match-scoped (`GET /api/matches/:id/leaderboard`) rankings ordered by `score`, `correctPredictions`, `accuracy`, and `updatedAt`.

---

## Fan Chat and Moderation

Fan chat (`backend/src/controllers/chatController.js`, `chatModeration.js`, `chatRateLimiter.js`, `LiveChatPanel.jsx`) supports persisted, moderated, real-time messaging per match.

- **Rate limiting:** In-memory sliding window (`chatRateLimiter.js`) enforcing **5 messages per 10 seconds** per user (HTTP `429`).
- **Two-stage moderation (`moderateMessage()`):**
  1. **Deterministic rules (always runs first):** Zero external latency/cost checks for empty text, length (`>500` chars), repeated character spam, repetitive word spam, promotional/link spam, and abusive language patterns.
  2. **Optional LLM moderation:** When `LLM_MODERATION_ENABLED=true` and `LLM_API_KEY` is configured, sends clean rule-passing messages to the shared `LLMClient` asking for a JSON verdict (`allowed`, `reason`, `category`). Fails safely to fallback if unavailable.
- **Persistence & broadcast:** Rejected messages return HTTP `422` (or emit `chat_error` over WS). Approved messages are saved in the `Chat` collection with moderation metadata (`source`: `rules`, `ai`, or `fallback`) and broadcast to all connected clients via the `chat` WebSocket event.

---

## Authentication and Authorization

- **Password hashing (`User.js`):** `bcryptjs` hashes passwords (salt rounds: `10`) in a Mongoose pre-save hook; `password` is excluded from queries by default (`select: false`).
- **Role enforcement:** Public `POST /api/auth/signup` always assigns `role: 'fan'` server-side so clients cannot escalate privileges to `admin`.
- **JWT middleware (`authMiddleware.js`):**
  - `protect` reads `Authorization: Bearer <token>`, verifies it with `JWT_SECRET`, loads the user from MongoDB, and attaches `req.user`.
  - `authorize(...allowedRoles)` guards admin-only endpoints: `POST /api/matches/:id/simulate` and `POST /api/matches/:id/predictions/settle`.
- **WebSocket identity:** Optional `token` query parameter is verified on connect via `authenticateSocketToken()`.
- **Frontend storage:** Stores token and sanitized user object in `localStorage` (`krikbuzz_auth_token`, `krikbuzz_auth_user`) and clears them automatically on logout or HTTP `401`.

---

## Overall Application Data Flow

```mermaid
sequenceDiagram
    participant Sim as BallSimulator
    participant DB as MongoDB Atlas
    participant WS as WebSocket Server
    participant CQ as CommentaryQueue
    participant LLM as LLMClient / Gemini
    participant UI as React Frontend

    Sim->>DB: Allocate monotonic seq via Counter
    Sim->>DB: Save Ball & update Match snapshot
    Sim->>WS: Emit persisted ball event
    WS->>UI: Broadcast {"type":"ball","seq":N,"ball":{...}}
    WS->>DB: Save Prediction snapshot & settle completed overs
    WS->>UI: Broadcast {"type":"prediction",...}
    WS-->>CQ: Enqueue commentary job (non-blocking)
    CQ->>LLM: Generate AI commentary (if configured & circuit closed)
    alt LLM succeeds
        LLM-->>CQ: Commentary text (source: "ai")
    else Missing key / timeout / open circuit / backpressure
        CQ-->>CQ: Deterministic fallback (source: "fallback")
    end
    CQ->>DB: Persist aiCommentary & commentarySource
    CQ->>WS: Emit commentary update
    WS->>UI: Broadcast {"type":"commentary","seq":N,...}
```

### Key Architectural Guarantees
- **Persist-first, broadcast-second:** Every delivery is committed to MongoDB with a unique monotonic `seq` before any client sees it.
- **Deterministic replay on reconnect:** Reconnecting clients send `since=<lastSeq>` and receive missed deliveries via the subscribe-and-buffer protocol with zero gaps or duplicates.
- **Non-blocking AI enrichment:** Slow or failing LLM calls never stall live score updates, predictions, or chat delivery.
- **Honest labeling:** Heuristic win probabilities (`v1-transparent-logistic`) and fallback commentary (`CONTEXT`) are explicitly distinguished from genuine LLM output (`AI`).

---

## Render Production Deployment Architecture

The repository includes a Render Blueprint ([`render.yaml`](render.yaml)) defining two separate services plus external managed persistence and optional AI. For step-by-step setup and environment variables, see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

```mermaid
flowchart TB
    User["User Browser (HTTPS / WSS)"]

    subgraph Render["Render Platform"]
        FE["Static Site: krikbuzz-live-frontend (React/Vite dist, SPA rewrite)"]
        BE["Web Service: krikbuzz-live-backend (Node.js, Express 5, /ws, BallSimulator)"]
    end

    Atlas[("MongoDB Atlas (MONGODB_URI)")]
    Gemini["Google Gemini OpenAI-Compatible API (Optional LLM_API_KEY)"]

    User -->|"Loads SPA"| FE
    User -->|"HTTPS REST (VITE_API_BASE_URL)"| BE
    User <-->|"WSS Live Stream (VITE_WS_URL)"| BE
    BE <-->|"Mongoose 9"| Atlas
    BE -.->|"HTTPS via LLMClient"| Gemini
```

### Service Separation & Configuration
- **Frontend (`krikbuzz-live-frontend`, Static Site):**
  - `rootDir: frontend`, build: `npm install && npm run build`, publish: `dist`.
  - SPA rewrite rule: `/*` → `/index.html`.
  - Configured with `VITE_API_BASE_URL` and `VITE_WS_URL` (backend secrets must never be placed in `VITE_*` variables).
- **Backend (`krikbuzz-live-backend`, Web Service):**
  - `rootDir: backend`, build: `npm install`, start: `npm start`, health check: `/api/health`.
  - Configured with `NODE_ENV=production`, `MONGODB_URI`, `JWT_SECRET`, `CORS_ORIGIN` (exact frontend origin without trailing slash), simulator controls, and optional `LLM_API_KEY` (default Gemini endpoint and `gemini-3.5-flash-lite` model in `render.yaml`).
- **Single-instance note & future scaling:** The current deployment runs cleanly as a single Node.js instance backed by MongoDB sequence replay. Horizontal scaling across multiple instances can be added in the future by introducing Redis Pub/Sub (`REDIS_URL`) to fan out `ball`, `commentary`, `prediction`, `chat`, and `match_completed` events while keeping MongoDB `Counter` + `{ matchId, seq }` as the replay source of truth.
