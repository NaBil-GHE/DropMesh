export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
}

/**
 * In-memory sliding window rate limiter keyed by IP or peer ID.
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
  }

  consume(key: string, now: number = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const timestamps = this.hits.get(key);

    if (!timestamps) {
      this.hits.set(key, [now]);
      return true;
    }

    // Prune expired timestamps
    let firstValidIdx = 0;
    while (firstValidIdx < timestamps.length && timestamps[firstValidIdx] <= cutoff) {
      firstValidIdx++;
    }
    if (firstValidIdx > 0) {
      timestamps.splice(0, firstValidIdx);
    }

    if (timestamps.length >= this.maxRequests) {
      return false;
    }

    timestamps.push(now);
    return true;
  }

  prune(now: number = Date.now()): void {
    const cutoff = now - this.windowMs;
    for (const [key, timestamps] of this.hits.entries()) {
      const remaining = timestamps.filter((ts) => ts > cutoff);
      if (remaining.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, remaining);
      }
    }
  }

  delete(key: string): void {
    this.hits.delete(key);
  }
}
