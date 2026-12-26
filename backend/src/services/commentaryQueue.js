/**
 * Bounded-concurrency asynchronous queue for per-ball AI commentary generation.
 *
 * Guarantees:
 *  - Non-blocking enqueue (live ball delivery is never delayed).
 *  - Bounded concurrency so Gemini/LLM requests never run unbounded.
 *  - Backpressure protection when queue exceeds `maxQueueSize`.
 *  - Duplicate-job prevention keyed by `matchId:seq`.
 *  - Honest metrics separating AI-generated vs. fallback commentaries.
 */
export class CommentaryQueue {
  constructor(options = {}) {
    this.concurrency = Math.max(1, Number(options.concurrency) || 2);
    this.maxQueueSize = Math.max(1, Number(options.maxQueueSize) || 50);
    this.maxRetries = Math.max(0, Number(options.maxRetries ?? 1));
    this.workerFn = options.workerFn || null;
    this.onResult = options.onResult || null;
    this.onBackpressure = options.onBackpressure || null;

    this.queue = [];
    this.activeCount = 0;
    this.seenKeys = new Set();

    this.stats = {
      enqueued: 0,
      duplicatesSkipped: 0,
      skippedBackpressure: 0,
      completedAi: 0,
      completedFallback: 0,
      failed: 0,
      retried: 0,
    };
  }

  getStats() {
    return {
      ...this.stats,
      active: this.activeCount,
      pending: this.queue.length,
      concurrency: this.concurrency,
      maxQueueSize: this.maxQueueSize,
    };
  }

  resetStats() {
    this.stats = {
      enqueued: 0,
      duplicatesSkipped: 0,
      skippedBackpressure: 0,
      completedAi: 0,
      completedFallback: 0,
      failed: 0,
      retried: 0,
    };
  }

  clear() {
    this.queue.length = 0;
    this.seenKeys.clear();
  }

  /**
   * Enqueues a commentary generation job for a single ball.
   * Returns synchronously so the live WebSocket feed is never blocked.
   */
  enqueue(job) {
    if (!job || !job.key) return false;

    if (this.seenKeys.has(job.key)) {
      this.stats.duplicatesSkipped += 1;
      return false;
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.stats.skippedBackpressure += 1;
      if (typeof this.onBackpressure === 'function') {
        Promise.resolve()
          .then(() => this.onBackpressure(job))
          .catch(() => {});
      }
      return false;
    }

    this.seenKeys.add(job.key);
    this.stats.enqueued += 1;
    this.queue.push({ ...job, attempts: 0 });
    this._drain();
    return true;
  }

  _drain() {
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.activeCount += 1;
      this._processItem(item).finally(() => {
        this.activeCount -= 1;
        this._drain();
      });
    }
  }

  async _processItem(item) {
    const runner = item.run || this.workerFn;
    if (typeof runner !== 'function') {
      this.seenKeys.delete(item.key);
      return;
    }

    try {
      const result = await runner(item);
      if (result) {
        if (result.commentarySource === 'ai') {
          this.stats.completedAi += 1;
        } else {
          this.stats.completedFallback += 1;
        }
        if (typeof this.onResult === 'function') {
          this.onResult(result, item);
        }
      }
    } catch {
      if (item.attempts < this.maxRetries) {
        this.stats.retried += 1;
        this.queue.push({ ...item, attempts: item.attempts + 1 });
        return;
      }
      this.stats.failed += 1;
    }
  }
}
