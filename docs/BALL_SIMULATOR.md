# Ball Simulator Architecture & Probability Configuration

The **Krikbuzz Live Ball Simulator** ([ballSimulator.js](../backend/src/services/ballSimulator.js)) is an independent, probability-based cricket delivery engine. It runs locally inside the backend with **zero dependency on external cricket APIs** and **zero dependency on the AI commentary service**.

---

## Core Principle: Separation from AI

```text
[Ball Simulator] ──► [MongoDB: Ball + Counter + Match] ──► [Score Calculator / REST / WebSocket]
                                   │
                                   ▼ (read-only)
                         [AI Commentary / Q&A Service]
```

- The **simulator** is the single source of truth for delivery outcomes, legality, extras, wickets, sequence numbers, innings, overs, and scores.
- The **AI service** (when added) may **only read persisted match/ball data** to enrich commentary or answer fan questions. It must never decide runs, wickets, extras, or mutate the official score.

---

## How Each Delivery Is Generated

1. **Read current state from MongoDB (`getCurrentInningsState`)**
   - Loads persisted deliveries for the match ordered by `seq`.
   - Uses `calculateScore()` to derive current `innings`, `totalRuns`, `wickets`, and `legalBalls`.
   - Prevents impossible states: when `wickets >= 10` or `legalBalls >= maxOversPerInnings * 6`, the simulator advances to the next innings (and cleanly rolls over after innings 4 to keep the continuous demo valid within schema bounds `1..4`).
   - Computes `over = Math.floor(legalBalls / 6)`, `nextBallNumber`, active `striker`, `nonStriker`, and `bowler`.

2. **Sample an outcome (`selectOutcome`)**
   - Draws a random number in `[0, totalWeight)` and walks the normalized probability distribution table (`outcomeWeights`).

3. **Apply cricket rules (`buildDeliveryOutcome`)**
   - **Legal deliveries** (`dot`, `single`, `double`, `triple`, `four`, `six`, `wicket`, `bye`, `leg-bye`): `isLegal = true`, advance `ballInOver` (`1..6`) and the over counter.
   - **Illegal deliveries** (`wide`, `no-ball`): `isLegal = false`, do **not** advance `legalBalls` or the over; `extraRuns = 1` (no-balls may also include occasional `batterRuns` off the bat).
   - **Wickets**: recorded separately via `isWicket = true` and `wicketType` (`bowled`, `caught`, `lbw`, `run-out`, `stumped`).
   - **Total runs**: always computed as `batterRuns + extraRuns`.
   - Generates deterministic template fallback commentary independent of AI.

4. **Allocate a persistent, monotonic sequence number (`getNextBallSequence`)**
   - Uses MongoDB `Counter.findOneAndUpdate({ _id: 'ball:demo' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' })`.
   - Enforced at the DB level by the partial unique index `{ matchId: 1, seq: 1 }` on `Ball`.

5. **Persist first, broadcast second**
   - Writes the `Ball` document to MongoDB and updates the `Match` snapshot (`teamA`/`teamB` score, wickets, overs, `currentInnings`).
   - Emits the `'ball'` event to `wsServer` **only after** persistence succeeds.

6. **Scoreboard calculation (`scoreCalculator.js`)**
   - Recomputes `totalRuns`, `wickets`, `legalBalls`, `overs` (base-6 notation like `1.2` for 8 legal balls), and `runRate` (`totalRuns / (legalBalls / 6)`, safely returning `0` when `legalBalls === 0`) directly from stored deliveries.

---

## Modifying the Probability Distribution

### Option 1: Environment Variable (`SIMULATOR_OUTCOME_WEIGHTS`)
Set either a built-in preset name (`balanced`, `high-scoring`, `bowling-friendly`) or a JSON object in `backend/.env`:

```env
# Preset name
SIMULATOR_OUTCOME_WEIGHTS=high-scoring

# Or custom JSON weights (automatically normalized to sum to 1.0)
SIMULATOR_OUTCOME_WEIGHTS={"dot":0.30,"single":0.25,"double":0.10,"triple":0.02,"four":0.12,"six":0.08,"wicket":0.05,"wide":0.03,"no-ball":0.02,"bye":0.01,"leg-bye":0.02}
```

### Option 2: Constructor Option
```js
import { BallSimulator } from './services/ballSimulator.js';

const simulator = new BallSimulator({
  matchId: 'demo',
  intervalMs: 2500,
  maxOversPerInnings: 20,
  outcomeWeights: {
    dot: 0.25,
    single: 0.25,
    four: 0.2,
    six: 0.15,
    wicket: 0.05,
    wide: 0.05,
    'no-ball': 0.05,
  },
});
```

### Option 3: Runtime Update
```js
simulator.setOutcomeWeights('bowling-friendly');
// or
simulator.setOutcomeWeights([{ key: 'six', weight: 0.5 }, { key: 'dot', weight: 0.5 }]);
```

Weights are validated (only allowed outcome keys, finite numbers `>= 0`, positive total) and normalized automatically so they always sum to `1.0`.

---

## Supported Outcomes

| Key | `batterRuns` | `extraRuns` | `extraType` | `isLegal` | `isWicket` |
|---|---|---|---|---|---|
| `dot` | 0 | 0 | `none` | `true` | `false` |
| `single` | 1 | 0 | `none` | `true` | `false` |
| `double` | 2 | 0 | `none` | `true` | `false` |
| `triple` | 3 | 0 | `none` | `true` | `false` |
| `four` | 4 | 0 | `none` | `true` | `false` |
| `six` | 6 | 0 | `none` | `true` | `false` |
| `wicket` | 0 | 0 | `none` | `true` | `true` |
| `wide` | 0 | 1 | `wide` | `false` | `false` |
| `no-ball` | 0 / 1 / 4 | 1 | `no-ball` | `false` | `false` |
| `bye` | 0 | 1 / 2 / 4 | `bye` | `true` | `false` |
| `leg-bye` | 0 | 1 / 2 | `leg-bye` | `true` | `false` |
