/**
 * Public directory read guard.
 * Client cache stays no-store. The in-process cache is optional and off
 * when ttlMs is 0, so a listing cannot go stale by default.
 * Limits are per process. They are friction, not a network firewall.
 */

export interface LimitDecision {
  allowed: boolean;
  retry_after: number;
}

export function directoryPublicHeaders(): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  };
}

export class WindowLimiter {
  private hits = new Map<string, number[]>();

  constructor(private readonly maxRequests: number, private readonly windowMs: number) {
    if (maxRequests < 1 || windowMs < 1) throw new Error("rate limit must be positive");
  }

  check(key: string, now: number): LimitDecision {
    const recent = (this.hits.get(key) ?? []).filter((stamp) => now - stamp < this.windowMs);
    if (recent.length >= this.maxRequests) {
      const retry = Math.ceil((this.windowMs - (now - recent[0])) / 1000);
      this.hits.set(key, recent);
      return { allowed: false, retry_after: Math.max(1, retry) };
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 1000) {
      const oldest = this.hits.keys().next().value;
      if (oldest !== undefined) this.hits.delete(oldest);
    }
    return { allowed: true, retry_after: 0 };
  }
}

export class DirectoryReadCache<T> {
  private at = 0;
  private hash = "";
  private value: T | null = null;

  constructor(private readonly ttlMs: number) {}

  get(hash: string, now: number): T | null {
    if (this.ttlMs <= 0 || this.value === null) return null;
    if (this.hash !== hash || now - this.at >= this.ttlMs) return null;
    return this.value;
  }

  set(hash: string, value: T, now: number): void {
    if (this.ttlMs <= 0) return;
    this.hash = hash;
    this.value = value;
    this.at = now;
  }
}
