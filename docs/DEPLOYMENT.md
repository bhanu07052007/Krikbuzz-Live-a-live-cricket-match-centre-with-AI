# Krikbuzz Live — Render Deployment & Environment Guide

This repository is prepared for deployment on **Render** using:
- **Render Web Service** (Node.js backend + WebSocket server)
- **Render Static Site** (React/Vite frontend)
- **MongoDB Atlas** (persistent database)
- **Google Gemini** (AI commentary, Ask the Match, and chat moderation)

A starter blueprint is provided in [`render.yaml`](../render.yaml). **Do not commit real credentials.**

---

## 1. Backend Environment Variables (Render Web Service)

- **Root Directory:** `backend`
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Health Check Path:** `/api/health`

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | Yes | `production` | Must be `production` on Render. |
| `PORT` | Yes | `5000` | Injected automatically by Render. |
| `MONGODB_URI` | Yes | — | MongoDB Atlas SRV string ending with `/krikbuzz_live?retryWrites=true&w=majority`. |
| `JWT_SECRET` | Yes | — | Long random secret (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`). |
| `JWT_EXPIRES_IN` | No | `7d` | JWT lifetime. |
| `CORS_ORIGIN` | Yes | — | Exact deployed frontend origin (no trailing slash), e.g., `https://krikbuzz-live-frontend.onrender.com`. |
| `SIMULATOR_ENABLED` | No | `true` | Enables the internal live demo ball simulator. |
| `SIMULATOR_INTERVAL_MS` | No | `3000` | Milliseconds between simulated deliveries. |
| `DEMO_AUTO_CYCLE` | No | `true` | Keeps `demo` always live by cycling cleanly after completion while preserving ball history and monotonic `seq`. |
| `DEMO_CYCLE_COOLDOWN_MS` | No | `10000` | Delay (ms) showing the completed match result before starting the next demo cycle. |
| `LLM_API_KEY` | No | `""` | Google Gemini API key (backend-only). Deterministic fallbacks activate automatically when unset. |
| `LLM_API_URL` | No | OpenAI URL | For Gemini: `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`. |
| `LLM_MODEL` | No | `gpt-4o-mini` | Recommended: `gemini-3.5-flash-lite`. |
| `LLM_TIMEOUT_MS` | No | `8000` | Shared request timeout (ms). |
| `LLM_COMMENTARY_ENABLED` | No | `true` | Toggle async AI commentary. |
| `LLM_COMMENTARY_EVENTS_ONLY` | No | `false` | `false` (spec default) queues AI commentary for every ball; set `true` to limit calls to key events on tight free-tier quotas. |
| `LLM_COMMENTARY_CONCURRENCY` | No | `2` | Bounded concurrent LLM commentary jobs. |
| `LLM_COMMENTARY_MAX_QUEUE` | No | `50` | Max queued jobs before backpressure falls back safely. |
| `LLM_ASK_ENABLED` | No | `true` | Toggle LLM Ask the Match. |
| `LLM_MODERATION_ENABLED` | No | `true` | Toggle LLM chat moderation. |
| `LLM_CIRCUIT_BREAKER_THRESHOLD` | No | `3` | Consecutive failures before opening circuit breaker. |
| `LLM_CIRCUIT_BREAKER_COOLDOWN_MS` | No | `60000` | Circuit breaker cooldown period (ms). |

---

## 2. Frontend Environment Variables (Render Static Site)

- **Root Directory:** `frontend`
- **Build Command:** `npm install && npm run build`
- **Publish Directory:** `dist`

| Variable | Required | Description |
| :--- | :---: | :--- |
| `VITE_API_BASE_URL` | Yes | Deployed backend HTTPS origin (no trailing slash), e.g., `https://krikbuzz-live-backend.onrender.com`. |
| `VITE_WS_URL` | Yes | Deployed backend WebSocket URL (no trailing slash), e.g., `wss://krikbuzz-live-backend.onrender.com/ws`. |

> Never put `LLM_API_KEY`, `JWT_SECRET`, or `MONGODB_URI` into any `VITE_*` variable.

---

## 3. Horizontal Scaling Note (Future Enhancement — G1 Redis Pub/Sub)

The current backend runs cleanly as a single Node.js instance with sequence-based MongoDB replay. To scale horizontally across multiple Render instances in the future:
1. Add Redis (`REDIS_URL`) and publish each persisted `ball`, `commentary`, `prediction`, `chat`, and `match_completed` event to a Redis channel keyed by `matchId`.
2. Subscribe each backend instance to that channel so clients connected to any instance receive live fan-out.
3. Keep MongoDB `Counter` + `{ matchId, seq }` unique index as the source of truth for missed-ball replay.

---

## 4. Gemini Free-Tier Quota Note (AI Commentary for Every Ball)

At `SIMULATOR_INTERVAL_MS=3000`, the continuous demo generates **20 balls/minute**. Enabling `LLM_COMMENTARY_EVENTS_ONLY=false` therefore attempts **~20 commentary requests/minute** (plus Ask the Match & chat moderation). On low free-tier RPM/RPD quotas, the bounded-concurrency queue + circuit breaker + deterministic fallback keep the live feed 100% uninterrupted and honestly label fallback messages as `CONTEXT` rather than `AI`. Set `LLM_COMMENTARY_EVENTS_ONLY=true` if you need to stay strictly within lower free-tier quotas.

---

## 5. Post-Deploy Smoke-Test Checklist

1. `GET /api/health` → `{"status":"ok"}`.
2. `GET /api/matches` → returns live `demo` match advancing every ~3s.
3. Frontend loads over HTTPS with zero console errors or mixed-content warnings.
4. WebSocket connects over `wss://` and displays `LIVE`.
5. Sign up, log in, submit prediction (`POST /api/matches/demo/predictions`), check leaderboard, send chat, ask a match question, log out.
6. Restart backend service and verify MongoDB history and monotonic `seq` remain intact.
