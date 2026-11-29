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

/**
 * Sliding-window attempt limiter for logins: at most `maxAttempts` failed attempts per key
 * (username) within `windowMs`. A successful login clears the key.
 *
 * Callers record an attempt *before* checking the password and reset on success. Because
 * the password check is async, recording afterwards would let many parallel guesses all
 * pass the "is it blocked?" check before the first failure was counted.
 *
 * @param {{ maxAttempts: number, windowMs: number, now?: () => number }} options  now() in ms
 */
export function createAttemptLimiter({ maxAttempts, windowMs, now = Date.now }) {
  const attempts = new Map(); // key -> timestamps (ms) of attempts inside the window
  const SWEEP_ABOVE = 10_000; // keys; bounds memory if someone tries thousands of usernames

  function recent(key) {
    const time = now();
    const list = (attempts.get(key) ?? []).filter((at) => time - at < windowMs);
    if (list.length > 0) attempts.set(key, list);
    else attempts.delete(key);
    return list;
  }

  function sweep() {
    if (attempts.size <= SWEEP_ABOVE) return;
    for (const key of [...attempts.keys()]) recent(key);
  }

  return {
    /** Seconds until another attempt is allowed; 0 means allowed now. */
    retryAfterSeconds(key) {
      const list = recent(key);
      if (list.length < maxAttempts) return 0;
      const freedAt = list[list.length - maxAttempts] + windowMs;
      return Math.max(1, Math.ceil((freedAt - now()) / 1000));
    },
    /** Count an attempt. Returns true if this attempt used up the allowance. */
    record(key) {
      const list = recent(key);
      list.push(now());
      attempts.set(key, list);
      sweep();
      return list.length >= maxAttempts;
    },
    reset(key) {
      attempts.delete(key);
    },
  };
}
