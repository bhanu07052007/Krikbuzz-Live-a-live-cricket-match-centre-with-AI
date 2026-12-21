import mongoose from 'mongoose';

/**
 * Connects to MongoDB Atlas using Mongoose.
 * Throws a clear error on failure instead of crashing silently,
 * so the caller (server startup or tests) can handle it gracefully.
 *
 * @param {string} uri - MongoDB connection string
 * @param {object} [options] - Optional Mongoose connect overrides (e.g. timeouts in tests)
 */
export async function connectDB(uri, options = {}) {
  if (!uri || typeof uri !== 'string') {
    throw new Error('Database connection failed: MONGODB_URI is not configured.');
  }

  mongoose.set('strictQuery', true);

  const connection = await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000,
    ...options,
  });

  return connection;
}

/**
 * Cleanly closes the active Mongoose connection (useful for graceful shutdown & tests).
 */
export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
