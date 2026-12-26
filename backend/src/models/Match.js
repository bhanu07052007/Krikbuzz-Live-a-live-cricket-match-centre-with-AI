import mongoose from 'mongoose';

const teamSnapshotSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Team name is required'],
      trim: true,
      maxlength: [60, 'Team name cannot exceed 60 characters'],
    },
    shortName: {
      type: String,
      required: [true, 'Team short name is required'],
      uppercase: true,
      trim: true,
      maxlength: [6, 'Short name cannot exceed 6 characters'],
    },
    score: {
      type: Number,
      default: 0,
      min: [0, 'Score cannot be negative'],
    },
    wickets: {
      type: Number,
      default: 0,
      min: [0, 'Wickets cannot be negative'],
      max: [10, 'Wickets cannot exceed 10'],
    },
    overs: {
      type: Number,
      default: 0,
      min: [0, 'Overs cannot be negative'],
    },
  },
  { _id: false }
);

const tossSchema = new mongoose.Schema(
  {
    winner: {
      type: String,
      trim: true,
      default: '',
    },
    decision: {
      type: String,
      enum: ['bat', 'bowl', ''],
      default: '',
    },
  },
  { _id: false }
);

const matchSchema = new mongoose.Schema(
  {
    slug: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: [60, 'Match slug cannot exceed 60 characters'],
    },
    title: {
      type: String,
      required: [true, 'Match title is required'],
      trim: true,
      maxlength: [120, 'Match title cannot exceed 120 characters'],
    },
    format: {
      type: String,
      required: [true, 'Match format is required'],
      enum: {
        values: ['T20', 'ODI', 'TEST'],
        message: 'Format must be T20, ODI, or TEST',
      },
    },
    status: {
      type: String,
      enum: {
        values: ['upcoming', 'live', 'completed', 'abandoned'],
        message: 'Invalid match status',
      },
      default: 'upcoming',
      index: true,
    },
    teamA: {
      type: teamSnapshotSchema,
      required: [true, 'Team A is required'],
    },
    teamB: {
      type: teamSnapshotSchema,
      required: [true, 'Team B is required'],
    },
    venue: {
      type: String,
      trim: true,
      default: '',
      maxlength: [120, 'Venue cannot exceed 120 characters'],
    },
    startTime: {
      type: Date,
      required: [true, 'Match start time is required'],
      index: true,
    },
    toss: {
      type: tossSchema,
      default: () => ({}),
    },
    currentInnings: {
      type: Number,
      enum: [1, 2, 3, 4],
      default: 1,
    },
    resultSummary: {
      type: String,
      trim: true,
      default: '',
      maxlength: [200, 'Result summary cannot exceed 200 characters'],
    },
    demoCycle: {
      type: Number,
      default: 1,
      min: 1,
    },
    cycleStartSeq: {
      type: Number,
      default: 0,
      min: 0,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Creator reference is required'],
    },
  },
  {
    timestamps: true,
  }
);

// Fast listing of live/upcoming/completed matches ordered by most recent
matchSchema.index({ status: 1, startTime: -1 });

// Unique slug index for stable public match IDs such as "demo" (ignores docs without slug)
matchSchema.index(
  { slug: 1 },
  {
    unique: true,
    partialFilterExpression: { slug: { $type: 'string' } },
  }
);

const Match = mongoose.model('Match', matchSchema);

export default Match;
