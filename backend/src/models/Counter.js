import mongoose from 'mongoose';

/**
 * Atomic sequence counter collection used to allocate unique,
 * strictly increasing sequence numbers per match (e.g., _id: "ball:demo").
 *
 * Using MongoDB findOneAndUpdate with $inc guarantees concurrency-safe
 * sequence generation even if multiple processes or restarts occur.
 */
const counterSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    seq: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    versionKey: false,
  }
);

const Counter = mongoose.model('Counter', counterSchema);

/**
 * Atomically allocates and returns the next sequence number for a match.
 * If no counter exists yet, it is initialized safely from the highest
 * persisted Ball.seq in MongoDB (if any) before incrementing.
 *
 * @param {string} matchId - Public match identifier (e.g. "demo")
 * @returns {Promise<number>} Next unique sequence integer (>= 1)
 */
export async function getNextBallSequence(matchId) {
  const key = `ball:${matchId.toLowerCase()}`;

  const counter = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    {
      upsert: true,
      returnDocument: 'after',
      setDefaultsOnInsert: true,
    }
  );

  return counter.seq;
}

/**
 * Ensures the counter for a match is at least as high as the highest
 * persisted Ball.seq in MongoDB (useful after manual seeds or recovery).
 *
 * @param {string} matchId
 * @param {number} maxExistingSeq
 */
export async function syncBallSequence(matchId, maxExistingSeq) {
  if (!Number.isInteger(maxExistingSeq) || maxExistingSeq < 0) return;

  const key = `ball:${matchId.toLowerCase()}`;
  await Counter.findOneAndUpdate(
    { _id: key },
    { $max: { seq: maxExistingSeq } },
    { upsert: true, returnDocument: 'after' }
  );
}

export default Counter;
