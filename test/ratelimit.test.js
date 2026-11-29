import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenBucket } from '../src/ratelimit.js';

function bucketWithClock(capacity, refillPerSecond) {
  let ms = 0;
  const bucket = createTokenBucket({ capacity, refillPerSecond, now: () => ms });
  return { bucket, advance: (by) => { ms += by; } };
}

test('allows a burst up to capacity, then refuses', () => {
  const { bucket } = bucketWithClock(3, 1);
  assert.deepEqual([1, 2, 3, 4].map(() => bucket.take('cam')), [true, true, true, false]);
});

test('refills at the given rate', () => {
  const { bucket, advance } = bucketWithClock(20, 20);
  for (let i = 0; i < 20; i++) assert.equal(bucket.take('cam'), true);
  assert.equal(bucket.take('cam'), false);
  advance(50); // 20 per second -> one token every 50 ms
  assert.equal(bucket.take('cam'), true);
  assert.equal(bucket.take('cam'), false);
  advance(500);
  const allowed = Array.from({ length: 20 }, () => bucket.take('cam')).filter(Boolean).length;
  assert.equal(allowed, 10);
});

test('never holds more than capacity, however long it was idle', () => {
  const { bucket, advance } = bucketWithClock(5, 10);
  advance(60_000);
  const allowed = Array.from({ length: 10 }, () => bucket.take('cam')).filter(Boolean).length;
  assert.equal(allowed, 5);
});

test('each key has its own bucket', () => {
  const { bucket } = bucketWithClock(1, 1);
  assert.equal(bucket.take('a'), true);
  assert.equal(bucket.take('a'), false);
  assert.equal(bucket.take('b'), true);
});
