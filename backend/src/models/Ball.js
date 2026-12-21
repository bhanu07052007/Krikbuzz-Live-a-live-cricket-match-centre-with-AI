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
  },
  {
    timestamps: true,
  }
);

// Prevent duplicate scoring of the same delivery within a match innings
ballSchema.index(
  { match: 1, innings: 1, over: 1, ballNumber: 1 },
  { unique: true }
);

// Fast reverse-chronological ball-by-ball commentary feed
ballSchema.index({ match: 1, createdAt: -1 });

const Ball = mongoose.model('Ball', ballSchema);

export default Ball;
