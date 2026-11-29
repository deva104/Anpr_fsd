// Hand-written rate limiting (no library).

/**
 * Token bucket: each key (a device) has a bucket holding up to `capacity` tokens, refilled
 * continuously at `refillPerSecond`. A request takes one token or is refused. This allows
 * a short burst (a camera flushing a few queued reads) but caps the sustained rate.
 *
 * @param {{ capacity: number, refillPerSecond: number, now?: () => number }} options
 *        now() returns milliseconds; tests pass a fake clock.
 */
export function createTokenBucket({ capacity, refillPerSecond, now = () => performance.now() }) {
  const buckets = new Map(); // key -> { tokens, updatedAt }

  return {
    /** true if the request may go ahead. */
    take(key) {
      const time = now();
      const bucket = buckets.get(key) ?? { tokens: capacity, updatedAt: time };
      // Refill for the time since the last request instead of running a timer per bucket.
      const elapsedSeconds = (time - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSeconds * refillPerSecond);
      bucket.updatedAt = time;
      buckets.set(key, bucket);
      if (bucket.tokens < 1) return false;
      bucket.tokens -= 1;
      return true;
    },
  };
}
