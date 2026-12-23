import mongoose from 'mongoose';

const chatSchema = new mongoose.Schema(
  {
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: [true, 'Match reference is required'],
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required'],
    },
    message: {
      type: String,
      required: [true, 'Message text is required'],
      trim: true,
      minlength: [1, 'Message cannot be empty'],
      maxlength: [500, 'Message cannot exceed 500 characters'],
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    moderatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    moderationStatus: {
      type: String,
      enum: ['approved', 'flagged', 'blocked'],
      default: 'approved',
    },
    moderationReason: {
      type: String,
      trim: true,
      default: '',
      maxlength: 200,
    },
    moderationSource: {
      type: String,
      enum: ['rules', 'ai', 'fallback'],
      default: 'rules',
    },
  },
  {
    timestamps: true,
  }
);

// Fast paginated retrieval of latest chat messages inside a match room
chatSchema.index({ match: 1, createdAt: -1 });

const Chat = mongoose.model('Chat', chatSchema);

export default Chat;
