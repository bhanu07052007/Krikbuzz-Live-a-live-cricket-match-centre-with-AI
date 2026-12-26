import dotenv from 'dotenv';

dotenv.config();

/**
 * Centralized environment configuration.
 * All process.env access goes through this module so defaults,
 * types, and required-variable checks live in one place.
 */
export const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: Number(process.env.PORT) || 5000,
  MONGODB_URI: process.env.MONGODB_URI || '',
  JWT_SECRET: process.env.JWT_SECRET || '',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',
  CORS_ORIGIN: process.env.CORS_ORIGIN || 'http://localhost:5173',
  SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED !== 'false',
  SIMULATOR_INTERVAL_MS: Math.max(500, Number(process.env.SIMULATOR_INTERVAL_MS) || 3000),
  DEMO_AUTO_CYCLE: process.env.DEMO_AUTO_CYCLE !== 'false',
  DEMO_CYCLE_COOLDOWN_MS: Math.max(
    1000,
    Number(process.env.DEMO_CYCLE_COOLDOWN_MS) || 10_000
  ),
  LLM_API_KEY: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
  LLM_API_URL:
    process.env.LLM_API_URL || 'https://api.openai.com/v1/chat/completions',
  LLM_MODEL: process.env.LLM_MODEL || 'gpt-4o-mini',
  LLM_TIMEOUT_MS: Math.max(1000, Number(process.env.LLM_TIMEOUT_MS) || 8000),
  LLM_COMMENTARY_ENABLED: process.env.LLM_COMMENTARY_ENABLED !== 'false',
  LLM_ASK_ENABLED: process.env.LLM_ASK_ENABLED !== 'false',
  LLM_MODERATION_ENABLED: process.env.LLM_MODERATION_ENABLED !== 'false',
  LLM_COMMENTARY_EVENTS_ONLY: process.env.LLM_COMMENTARY_EVENTS_ONLY === 'true',
  LLM_COMMENTARY_CONCURRENCY: Math.max(
    1,
    Number(process.env.LLM_COMMENTARY_CONCURRENCY) || 2
  ),
  LLM_COMMENTARY_MAX_QUEUE: Math.max(
    5,
    Number(process.env.LLM_COMMENTARY_MAX_QUEUE) || 50
  ),
  LLM_CIRCUIT_BREAKER_THRESHOLD: Math.max(
    1,
    Number(process.env.LLM_CIRCUIT_BREAKER_THRESHOLD) || 3
  ),
  LLM_CIRCUIT_BREAKER_COOLDOWN_MS: Math.max(
    1000,
    Number(process.env.LLM_CIRCUIT_BREAKER_COOLDOWN_MS) || 60_000
  ),
};

/**
 * Fail fast at server startup if critical secrets or DB URI are missing.
 */
export function validateEnv() {
  const missing = [];

  if (!env.MONGODB_URI) missing.push('MONGODB_URI');
  if (!env.JWT_SECRET) missing.push('JWT_SECRET');

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'Copy backend/.env.example to backend/.env and fill in the values.'
    );
  }
}
