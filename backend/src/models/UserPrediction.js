import mongoose from 'mongoose';

/**
 * Stores individual user match-winner predictions for leaderboard scoring.
 * Separate from the system-level `Prediction` model (Day 1) which stores
 * match win-probability snapshots.
 */
const userPredictionSchema = new mongoose.Schema(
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
    predictedWinner: {
      type: String,
      enum: {
        values: ['teamA', 'teamB'],
        message: 'predictedWinner must be either teamA or teamB',
      },
      required: [true, 'Predicted winner is required'],
    },
    predictedTeamName: {
      type: String,
      required: [true, 'Predicted team name is required'],
      trim: true,
      maxlength: 80,
    },
    confidenceAtPrediction: {
      type: Number,
      min: 0,
      max: 100,
      default: 50,
    },
    status: {
      type: String,
      enum: ['pending', 'won', 'lost'],
      default: 'pending',
      index: true,
    },
    pointsAwarded: {
      type: Number,
      default: 0,
      min: 0,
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

// Prevent duplicate predictions by the same user on the same match
userPredictionSchema.index({ match: 1, user: 1 }, { unique: true });

const UserPrediction = mongoose.model('UserPrediction', userPredictionSchema);

export default UserPrediction;
