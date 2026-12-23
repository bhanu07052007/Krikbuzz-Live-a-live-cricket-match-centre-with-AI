import http from 'node:http';
import app from './app.js';
import { env, validateEnv } from './config/env.js';
import { connectDB, disconnectDB } from './config/db.js';
import { ballSimulator } from './services/ballSimulator.js';
import { attachWebSocketServer } from './services/wsServer.js';

async function startServer() {
  try {
    validateEnv();
    await connectDB(env.MONGODB_URI);
    console.log('Connected to MongoDB successfully');

    const server = http.createServer(app);
    const wsManager = attachWebSocketServer(server, ballSimulator);
    app.locals.wsManager = wsManager;

    server.listen(env.PORT, async () => {
      console.log(`Krikbuzz Live API running on port ${env.PORT} (${env.NODE_ENV})`);
      console.log(`WebSocket endpoint ready at ws://localhost:${env.PORT}/ws`);

      if (env.SIMULATOR_ENABLED) {
        try {
          await ballSimulator.start();
        } catch (simErr) {
          console.error('Failed to start ball simulator:', simErr.message);
        }
      }
    });

    // Graceful shutdown handlers
    const shutdown = async (signal) => {
      console.log(`\n${signal} received. Closing simulator, WebSockets, server, and database...`);
      ballSimulator.stop();
      await wsManager.close();
      server.close(async () => {
        await disconnectDB();
        process.exit(0);
      });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (error) {
    console.error('Server startup failed:', error.message);
    process.exit(1);
  }
}

startServer();
