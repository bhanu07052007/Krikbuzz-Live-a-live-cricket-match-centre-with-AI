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
  LLM_API_KEY: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
  LLM_API_URL:
    process.env.LLM_API_URL || 'https://api.openai.com/v1/chat/completions',
  LLM_MODEL: process.env.LLM_MODEL || 'gpt-4o-mini',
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
