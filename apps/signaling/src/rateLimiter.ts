export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxEntries?: number;
  maxKeyLength?: number;
}

/**
 * Bounded in-memory sliding window rate limiter keyed by IP or peer ID.
 * Caps key length and Map cardinality (evicting oldest entries on overflow)
 * to prevent unbounded heap growth.
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxEntries: number;
  private readonly maxKeyLength: number;

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.maxKeyLength = options.maxKeyLength ?? 128;
  }

  get size(): number {
    return this.hits.size;
  }

  consume(rawKey: string, now: number = Date.now()): boolean {
    const key = rawKey.length > this.maxKeyLength ? rawKey.slice(0, this.maxKeyLength) : rawKey;
    const cutoff = now - this.windowMs;
    const timestamps = this.hits.get(key);

    if (!timestamps) {
      if (this.hits.size >= this.maxEntries) {
        this.prune(now);
        // If still at capacity, evict oldest inserted entry (Map preserves insertion order)
        if (this.hits.size >= this.maxEntries) {
          const oldestKey = this.hits.keys().next().value;
          if (oldestKey !== undefined) {
            this.hits.delete(oldestKey);
          }
        }
      }
      this.hits.set(key, [now]);
      return true;
    }

    // Prune expired timestamps in-place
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
      let firstValidIdx = 0;
      while (firstValidIdx < timestamps.length && timestamps[firstValidIdx] <= cutoff) {
        firstValidIdx++;
      }
      if (firstValidIdx >= timestamps.length) {
        this.hits.delete(key);
      } else if (firstValidIdx > 0) {
        timestamps.splice(0, firstValidIdx);
      }
    }
  }

  delete(key: string): void {
    this.hits.delete(key);
  }
}
