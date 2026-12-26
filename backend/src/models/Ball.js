import mongoose from 'mongoose';

const extrasSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['none', 'wide', 'no-ball', 'bye', 'leg-bye', 'penalty'],
      default: 'none',
    },
    runs: {
      type: Number,
      default: 0,
      min: [0, 'Extra runs cannot be negative'],
    },
  },
  { _id: false }
);

const ballSchema = new mongoose.Schema(
  {
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: [true, 'Match reference is required'],
      index: true,
    },
    matchId: {
      type: String,
      trim: true,
      lowercase: true,
      index: true,
    },
    seq: {
      type: Number,
      min: [1, 'Sequence number must be >= 1'],
    },
    cycle: {
      type: Number,
      default: 1,
      min: [1, 'Cycle number must be >= 1'],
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
    ballNumber: {
      type: Number,
      required: [true, 'Ball number is required'],
      min: 1,
    },
    ballInOver: {
      type: Number,
      default: 1,
      min: [0, 'Ball in over cannot be negative'],
      max: [6, 'Legal ball in over cannot exceed 6'],
    },
    striker: {
      type: String,
      required: [true, 'Striker name is required'],
      trim: true,
    },
    nonStriker: {
      type: String,
      trim: true,
      default: '',
    },
    bowler: {
      type: String,
      required: [true, 'Bowler name is required'],
      trim: true,
    },
    runs: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'Runs cannot be negative'],
      max: [7, 'Runs off a single delivery cannot exceed 7'],
    },
    batterRuns: {
      type: Number,
      default: 0,
      min: [0, 'Batter runs cannot be negative'],
      max: [7, 'Batter runs off a single delivery cannot exceed 7'],
    },
    extraRuns: {
      type: Number,
      default: 0,
      min: [0, 'Extra runs cannot be negative'],
    },
    totalRuns: {
      type: Number,
      default: 0,
      min: [0, 'Total runs cannot be negative'],
    },
    extraType: {
      type: String,
      enum: ['none', 'wide', 'no-ball', 'bye', 'leg-bye', 'penalty'],
      default: 'none',
    },
    isLegal: {
      type: Boolean,
      default: true,
    },
    extras: {
      type: extrasSchema,
      default: () => ({}),
    },
    isWicket: {
      type: Boolean,
      default: false,
    },
    wicketType: {
      type: String,
      enum: ['none', 'bowled', 'caught', 'lbw', 'run-out', 'stumped', 'hit-wicket', 'retired'],
      default: 'none',
    },
    commentary: {
      type: String,
      required: [true, 'Ball commentary is required'],
      trim: true,
      maxlength: [500, 'Commentary cannot exceed 500 characters'],
    },
    aiCommentary: {
      type: String,
      trim: true,
      default: '',
      maxlength: [600, 'AI commentary cannot exceed 600 characters'],
    },
    commentarySource: {
      type: String,
      enum: ['simulator', 'ai', 'fallback'],
      default: 'simulator',
    },
    commentaryGeneratedAt: {
      type: Date,
      default: null,
    },
    totalScoreAfterBall: {
      type: Number,
      required: true,
      min: 0,
    },
    wicketsAfterBall: {
      type: Number,
      required: true,
      min: 0,
      max: 10,
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

// Prevent duplicate scoring of the same delivery within a match cycle & innings
ballSchema.index(
  { match: 1, cycle: 1, innings: 1, over: 1, ballNumber: 1 },
  { unique: true }
);

// Prevent duplicate sequence numbers per matchId and support fast ordered replay
ballSchema.index(
  { matchId: 1, seq: 1 },
  {
    unique: true,
    partialFilterExpression: {
      matchId: { $type: 'string' },
      seq: { $type: 'number' },
    },
  }
);

// Fast reverse-chronological ball-by-ball commentary feed
ballSchema.index({ match: 1, createdAt: -1 });

const Ball = mongoose.model('Ball', ballSchema);

export default Ball;
