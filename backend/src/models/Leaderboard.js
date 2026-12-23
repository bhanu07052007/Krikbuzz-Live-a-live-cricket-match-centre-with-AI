import mongoose from 'mongoose';

/**
 * Persistent leaderboard stats per user.
 * Updated atomically when match predictions are settled.
 */
const leaderboardSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required'],
      unique: true,
    },
    displayName: {
      type: String,
      required: [true, 'Display name is required'],
      trim: true,
      maxlength: 80,
    },
    totalPredictions: {
      type: Number,
      default: 0,
      min: 0,
    },
    correctPredictions: {
      type: Number,
      default: 0,
      min: 0,
    },
    score: {
      type: Number,
      default: 0,
      min: 0,
    },
    accuracy: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
  },
  {
    timestamps: true,
  }
);

// Fast leaderboard sorting by score, then accuracy, then oldest tie-break
leaderboardSchema.index({ score: -1, correctPredictions: -1, accuracy: -1, updatedAt: 1 });

const Leaderboard = mongoose.model('Leaderboard', leaderboardSchema);

export default Leaderboard;
