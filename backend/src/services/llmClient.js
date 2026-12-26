import { env } from '../config/env.js';

const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Redacts any accidental API keys or tokens from provider messages before logging.
 */
function sanitizeLogText(text, apiKey = '') {
  if (!text) return '';
  let out = String(text).replace(/\s+/g, ' ').trim();
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('[REDACTED_KEY]');
  }
  return out
    .replace(/AIza[A-Za-z0-9_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[A-Za-z0-9._-]{10,}/g, '[REDACTED_KEY]')
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .slice(0, 200);
}

/**
 * Extracts a short, sanitized error summary from an OpenAI- or Gemini-style error response.
 * Supports both `{ error: { message, status } }` and `[{ error: { message, status } }]`.
 */
async function readSanitizedErrorDetails(response, apiKey) {
  try {
    if (typeof response?.text === 'function') {
      const raw = await response.text();
      if (!raw) return '';
      try {
        const parsed = JSON.parse(raw);
        const errObj = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
        if (errObj) {
          const parts = [errObj.status, errObj.message].filter(Boolean);
          return sanitizeLogText(parts.join(': '), apiKey);
        }
      } catch {
        return sanitizeLogText(raw, apiKey);
      }
      return sanitizeLogText(raw, apiKey);
    }
  } catch {
    // Ignore body read failures; HTTP status is already captured
  }
  return '';
}

/**
 * Shared OpenAI-compatible Chat Completions client with:
 *  - Centralized timeout handling (AbortController covering full response)
 *  - Safe response parsing & validation
 *  - Circuit breaker for auth (401/403), rate limit (429), temporary 503, and repeated failures
 *  - Secret-safe duration & status logging (never logs API keys or authorization headers)
 */
export class LLMClient {
  constructor(options = {}) {
    this.failureThreshold =
      options.failureThreshold ?? env.LLM_CIRCUIT_BREAKER_THRESHOLD ?? 3;
    this.cooldownMs =
      options.cooldownMs ?? env.LLM_CIRCUIT_BREAKER_COOLDOWN_MS ?? 60_000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.logger = options.logger ?? console;

    this.consecutiveFailures = 0;
    this.openedUntil = 0;
    this.lastFailureReason = '';
  }

  /**
   * Returns a read-only snapshot of the circuit breaker state.
   */
  getState() {
    const now = this.nowFn();
    const isOpen = this.openedUntil > now;
    return {
      state: isOpen ? 'open' : 'closed',
      consecutiveFailures: this.consecutiveFailures,
      openedUntil: isOpen ? this.openedUntil : 0,
      remainingCooldownMs: isOpen ? this.openedUntil - now : 0,
      lastFailureReason: this.lastFailureReason,
    };
  }

  /**
   * Resets circuit breaker counters and closes the circuit (useful for tests).
   */
  reset() {
    this.consecutiveFailures = 0;
    this.openedUntil = 0;
    this.lastFailureReason = '';
  }

  /**
   * Records a successful LLM response and closes the circuit.
   */
  recordSuccess() {
    this.consecutiveFailures = 0;
    this.openedUntil = 0;
    this.lastFailureReason = '';
  }

  /**
   * Records a failure and opens the circuit immediately for auth/rate-limit/503 errors
   * or once consecutive failures reach `failureThreshold`.
   */
  recordFailure(reason, { immediateOpen = false, retryAfterMs = null, status = null } = {}) {
    this.consecutiveFailures += 1;
    this.lastFailureReason = reason;

    const shouldOpen =
      immediateOpen || this.consecutiveFailures >= this.failureThreshold;

    if (shouldOpen) {
      const waitMs =
        typeof retryAfterMs === 'number' && retryAfterMs > 0
          ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)
          : this.cooldownMs;
      this.openedUntil = this.nowFn() + waitMs;
      this.logger.warn(
        `[LLMClient] Circuit opened for ${Math.round(waitMs / 1000)}s ` +
          `(reason=${reason}${status ? `, status=${status}` : ''}, failures=${this.consecutiveFailures})`
      );
    }
  }

  /**
   * Executes an OpenAI-compatible chat completion request safely.
   * Never throws unhandled errors; always returns a structured result object.
   *
   * @param {object} params
   * @param {Array<{role: string, content: string}>} params.messages
   * @param {number} [params.temperature=0.3]
   * @param {number} [params.maxTokens=120]
   * @param {number} [params.timeoutMs]
   * @param {boolean} [params.enabled=true]
   * @param {string} [params.feature='llm']
   * @param {string} [params.apiKey]
   * @param {string} [params.apiUrl]
   * @param {string} [params.model]
   * @param {Function} [params.fetchFn]
   * @returns {Promise<{ ok: boolean, content: string, reason: string, status?: number, durationMs?: number }>}
   */
  async callChatCompletion({
    messages,
    temperature = 0.3,
    maxTokens = 120,
    timeoutMs,
    enabled = true,
    feature = 'llm',
    apiKey,
    apiUrl,
    model,
    fetchFn,
  }) {
    if (!enabled) {
      return { ok: false, content: '', reason: 'feature_disabled' };
    }

    const isTestEnv = (process.env.NODE_ENV || env.NODE_ENV) === 'test';
    if (isTestEnv && fetchFn === undefined) {
      return { ok: false, content: '', reason: 'disabled_in_test' };
    }

    const resolvedApiKey = apiKey ?? env.LLM_API_KEY;
    const resolvedFetch = fetchFn ?? globalThis.fetch;

    if (!resolvedApiKey || typeof resolvedFetch !== 'function') {
      return { ok: false, content: '', reason: 'missing_api_key' };
    }

    if (this.openedUntil > this.nowFn()) {
      return { ok: false, content: '', reason: 'circuit_open' };
    }

    const resolvedApiUrl = apiUrl ?? env.LLM_API_URL;
    const resolvedModel = model ?? env.LLM_MODEL;
    const resolvedTimeoutMs = timeoutMs ?? env.LLM_TIMEOUT_MS ?? 8000;

    const startedAt = this.nowFn();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), resolvedTimeoutMs);

    try {
      const response = await resolvedFetch(resolvedApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resolvedApiKey}`,
        },
        body: JSON.stringify({
          model: resolvedModel,
          temperature,
          max_tokens: maxTokens,
          messages,
        }),
        signal: controller.signal,
      });

      const elapsedMs = () => Math.max(0, this.nowFn() - startedAt);

      if (!response || !response.ok) {
        const status = response?.status ?? 0;
        const durationMs = elapsedMs();
        const details = await readSanitizedErrorDetails(response, resolvedApiKey);
        const detailSuffix = details ? ` detail="${details}"` : '';

        if (status === 401 || status === 403) {
          this.logger.warn(
            `[LLMClient:${feature}] Auth failed (status=${status}, durationMs=${durationMs})${detailSuffix}`
          );
          this.recordFailure('auth_error', { immediateOpen: true, status });
          return { ok: false, content: '', reason: 'auth_error', status, durationMs };
        }

        if (status === 429) {
          const rawRetry = response?.headers?.get?.('retry-after');
          const parsedSeconds = rawRetry ? Number(rawRetry) : NaN;
          const retryAfterMs =
            Number.isFinite(parsedSeconds) && parsedSeconds > 0
              ? parsedSeconds * 1000
              : null;
          this.logger.warn(
            `[LLMClient:${feature}] Rate limited (status=${status}, durationMs=${durationMs})${detailSuffix}`
          );
          this.recordFailure('rate_limited', {
            immediateOpen: true,
            retryAfterMs,
            status,
          });
          return { ok: false, content: '', reason: 'rate_limited', status, durationMs };
        }

        if (status === 503) {
          this.logger.warn(
            `[LLMClient:${feature}] Provider temporarily unavailable (status=503, durationMs=${durationMs})${detailSuffix}`
          );
          this.recordFailure('service_unavailable', { immediateOpen: true, status });
          return {
            ok: false,
            content: '',
            reason: 'service_unavailable',
            status,
            durationMs,
          };
        }

        const reason = status >= 500 && status <= 599 ? 'server_error' : 'http_error';
        this.logger.warn(
          `[LLMClient:${feature}] Provider returned HTTP ${status || 'unknown'} ` +
            `(reason=${reason}, durationMs=${durationMs})${detailSuffix}`
        );
        this.recordFailure(reason, { status });
        return { ok: false, content: '', reason, status, durationMs };
      }

      let data;
      try {
        data = await response.json();
      } catch {
        const durationMs = elapsedMs();
        this.recordFailure('malformed_response');
        this.logger.warn(
          `[LLMClient:${feature}] Failed to parse provider JSON response (durationMs=${durationMs})`
        );
        return { ok: false, content: '', reason: 'malformed_response', durationMs };
      }

      const rawContent = data?.choices?.[0]?.message?.content;
      const content = typeof rawContent === 'string' ? rawContent.trim() : '';
      const durationMs = elapsedMs();

      if (!content) {
        this.recordFailure('malformed_response');
        this.logger.warn(
          `[LLMClient:${feature}] Provider returned empty or malformed content (durationMs=${durationMs})`
        );
        return { ok: false, content: '', reason: 'malformed_response', durationMs };
      }

      this.recordSuccess();
      if (typeof this.logger.info === 'function') {
        this.logger.info(
          `[LLMClient:${feature}] Success (model=${resolvedModel}, durationMs=${durationMs})`
        );
      }
      return { ok: true, content, reason: '', durationMs };
    } catch (err) {
      const durationMs = Math.max(0, this.nowFn() - startedAt);
      const isTimeout = err?.name === 'AbortError';
      const reason = isTimeout ? 'timeout' : 'network_error';
      this.recordFailure(reason);
      this.logger.warn(
        `[LLMClient:${feature}] Request failed (reason=${reason}, durationMs=${durationMs}, timeoutMs=${resolvedTimeoutMs})`
      );
      return { ok: false, content: '', reason, durationMs };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const llmClient = new LLMClient();

/**
 * Convenience helper forwarding to the shared `llmClient` singleton.
 */
export function callChatCompletion(params) {
  const client = params?.client ?? llmClient;
  return client.callChatCompletion(params);
}
