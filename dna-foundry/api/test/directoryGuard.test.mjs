import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const guard = require(join(here, "../dist/services/directoryGuard.js"));

test("public directory headers refuse shared caches and framing", () => {
  const headers = guard.directoryPublicHeaders();
  assert.equal(headers["Cache-Control"], "no-store");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.equal(headers["Referrer-Policy"], "no-referrer");
  assert.equal(headers["X-Frame-Options"], "DENY");
});

test("read limiter trips on the third call inside the window", () => {
  const limiter = new guard.WindowLimiter(2, 60_000);
  assert.equal(limiter.check("127.0.0.1", 1_000).allowed, true);
  assert.equal(limiter.check("127.0.0.1", 1_100).allowed, true);
  const blocked = limiter.check("127.0.0.1", 1_200);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retry_after >= 1);
  assert.equal(limiter.check("other", 1_200).allowed, true);
  assert.equal(limiter.check("127.0.0.1", 61_200).allowed, true);
});

test("limiter retry shrinks as the window ages", () => {
  const limiter = new guard.WindowLimiter(1, 10_000);
  assert.equal(limiter.check("a", 0).allowed, true);
  const blocked = limiter.check("a", 2_500);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retry_after, 8);
});

test("cache misses on the exact ttl boundary", () => {
  const cache = new guard.DirectoryReadCache(100);
  cache.set("h", { n: 1 }, 0);
  assert.deepEqual(cache.get("h", 99), { n: 1 });
  assert.equal(cache.get("h", 100), null);
});

test("header set has no extra names", () => {
  assert.deepEqual(Object.keys(guard.directoryPublicHeaders()).sort(), [
    "Cache-Control",
    "Referrer-Policy",
    "X-Content-Type-Options",
    "X-Frame-Options",
  ]);
});

test("read cache hits only for the same hash inside the ttl", () => {
  const off = new guard.DirectoryReadCache(0);
  off.set("abc", { count: 1 }, 10);
  assert.equal(off.get("abc", 11), null);

  const cache = new guard.DirectoryReadCache(1_000);
  assert.equal(cache.get("abc", 10), null);
  cache.set("abc", { count: 1 }, 10);
  assert.deepEqual(cache.get("abc", 20), { count: 1 });
  assert.equal(cache.get("def", 20), null);
  assert.equal(cache.get("abc", 1_010), null);
});
