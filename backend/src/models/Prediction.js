import mongoose from 'mongoose';

const predictionSchema = new mongoose.Schema(
  {
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: [true, 'Match reference is required'],
      index: true,
    },
    ball: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Ball',
      default: null,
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
    teamAWinProb: {
      type: Number,
      required: [true, 'Team A win probability is required'],
      min: [0, 'Probability cannot be less than 0'],
      max: [100, 'Probability cannot exceed 100'],
    },
    teamBWinProb: {
      type: Number,
      required: [true, 'Team B win probability is required'],
      min: [0, 'Probability cannot be less than 0'],
      max: [100, 'Probability cannot exceed 100'],
    },
    projectedScore: {
      type: Number,
      min: [0, 'Projected score cannot be negative'],
      default: null,
    },
    summary: {
      type: String,
      trim: true,
      default: '',
      maxlength: [400, 'Prediction summary cannot exceed 400 characters'],
    },
    modelVersion: {
      type: String,
      trim: true,
      default: 'v1',
    },
  },
  {
    timestamps: true,
  }
);

// Ensure combined win probabilities do not exceed 100% (allows <= 100 for draw/tie margin in Tests)
predictionSchema.pre('validate', function checkProbabilitySum() {
  if (this.teamAWinProb + this.teamBWinProb > 100.01) {
    this.invalidate(
      'teamBWinProb',
      'Combined win probabilities (teamAWinProb + teamBWinProb) cannot exceed 100%'
    );
  }
});

// Efficient retrieval of prediction timeline charts per match
predictionSchema.index({ match: 1, innings: 1, over: 1, createdAt: -1 });

const Prediction = mongoose.model('Prediction', predictionSchema);

export default Prediction;
