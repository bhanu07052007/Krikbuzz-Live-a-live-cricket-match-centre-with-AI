import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import healthRoutes from './routes/healthRoutes.js';
import authRoutes from './routes/authRoutes.js';
import matchRoutes from './routes/matchRoutes.js';
import predictionRoutes from './routes/predictionRoutes.js';
import leaderboardRoutes from './routes/leaderboardRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import askRoutes from './routes/askRoutes.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';

/**
 * Creates and configures the Express application instance.
 * Exporting the factory separately from server.js makes automated testing clean
 * because Supertest can mount the app without opening a real TCP port.
 */
export function createApp() {
  const app = express();

  // Security headers
  app.use(helmet());

  // Cross-Origin Resource Sharing
  app.use(
    cors({
      origin: env.CORS_ORIGIN,
      credentials: true,
    })
  );

  // Body parsing with a small payload limit to protect against oversized requests
  app.use(express.json({ limit: '10kb' }));

  // API Routes
  app.use('/api/health', healthRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/matches', matchRoutes);
  app.use('/api/matches', predictionRoutes);
  app.use('/api/matches', chatRoutes);
  app.use('/api/matches', askRoutes);
  app.use('/api/leaderboard', leaderboardRoutes);

  // 404 handler for unknown routes
  app.use(notFoundHandler);

  // Centralized error handler (must be registered last)
  app.use(errorHandler);

  return app;
}

const app = createApp();
export default app;
