import mongoose from 'mongoose';

export const ALLOWED_OVER_BUCKETS = ['0-5', '6-10', '11+'];

/**
 * Stores per-user, per-over run-bucket predictions (0-5, 6-10, 11+).
 * Separate from UserPrediction (match winner) and Prediction (system win probability).
 */
const overPredictionSchema = new mongoose.Schema(
  {
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: [true, 'Match reference is required'],
      index: true,
    },
    matchId: {
      type: String,
      required: [true, 'Public matchId is required'],
      trim: true,
      lowercase: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required'],
      index: true,
    },
    innings: {
      type: Number,
      required: [true, 'Innings number is required'],
      min: 1,
      max: 4,
    },
    over: {
      type: Number,
      required: [true, 'Over number is required'],
      min: 0,
    },
    bucket: {
      type: String,
      required: [true, 'Bucket is required'],
      enum: {
        values: ALLOWED_OVER_BUCKETS,
        message: 'Bucket must be one of: 0-5, 6-10, 11+',
      },
    },
    actualRuns: {
      type: Number,
      default: null,
      min: 0,
    },
    actualBucket: {
      type: String,
      enum: [...ALLOWED_OVER_BUCKETS, null],
      default: null,
    },
    pointsAwarded: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ['pending', 'scored'],
      default: 'pending',
      index: true,
    },
    scored: {
      type: Boolean,
      default: false,
      index: true,
    },
    scoredAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Strictly one prediction per fan per over per innings per match
overPredictionSchema.index({ match: 1, user: 1, innings: 1, over: 1 }, { unique: true });

const OverPrediction = mongoose.model('OverPrediction', overPredictionSchema);

export default OverPrediction;
