/**
 * In-memory sliding-window per-user chat rate limiter.
 * Enforces both a burst cap (maxMessages per windowMs) and a minimum cooldown
 * between consecutive messages from the same user.
 */
export class ChatRateLimiter {
  constructor(options = {}) {
    this.windowMs = options.windowMs ?? 10_000; // 10 seconds
    this.maxMessages = options.maxMessages ?? 5; // max 5 msgs / 10s
    this.minCooldownMs = options.minCooldownMs ?? 0; // exact 5/10s sliding window by default
    this.userTimestamps = new Map(); // Map<userId, number[]>
  }

  /**
   * Checks whether `userId` may send a message at `now`.
   * If allowed, records the timestamp.
   *
   * @param {string} userId
   * @param {number} [now]
   * @returns {{ allowed: boolean, retryAfterMs: number, reason: string }}
   */
  check(userId, now = Date.now()) {
    const key = String(userId);
    const cutoff = now - this.windowMs;
    const history = (this.userTimestamps.get(key) || []).filter((ts) => ts > cutoff);

    // Check minimum cooldown
    if (history.length > 0) {
      const lastTs = history[history.length - 1];
      const elapsed = now - lastTs;
      if (elapsed < this.minCooldownMs) {
        this.userTimestamps.set(key, history);
        return {
          allowed: false,
          retryAfterMs: this.minCooldownMs - elapsed,
          reason: 'You are sending messages too quickly. Please wait a moment.',
        };
      }
    }

    // Check burst window cap
    if (history.length >= this.maxMessages) {
      const oldestInWindow = history[0];
      const retryAfterMs = Math.max(250, oldestInWindow + this.windowMs - now);
      this.userTimestamps.set(key, history);
      return {
        allowed: false,
        retryAfterMs,
        reason: `Rate limit exceeded (max ${this.maxMessages} messages per ${Math.round(this.windowMs / 1000)}s).`,
      };
    }

    history.push(now);
    this.userTimestamps.set(key, history);
    return { allowed: true, retryAfterMs: 0, reason: '' };
  }

  reset(userId) {
    if (userId) {
      this.userTimestamps.delete(String(userId));
    } else {
      this.userTimestamps.clear();
    }
  }
}

export const chatRateLimiter = new ChatRateLimiter();
