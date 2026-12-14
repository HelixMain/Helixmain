/**
 * In-process request metrics (MASTER §14 observability). Aggregate only:
 * route pattern + status class + latency buckets + named refusal codes.
 * No tenant ids, no values, no secrets — the table is bounded (route
 * patterns are a closed set from the router; a hard cap refuses new keys
 * rather than growing without bound). Counters reset on restart; durable
 * history is the audit ledger's job, not this surface's.
 */

export const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const;
const MAX_ROUTES = 512;
const MAX_CODES = 512;

interface RouteStats {
  count: number;
  errors_4xx: number;
  errors_5xx: number;
  latencyCount: number;
  latencySumMs: number;
  latencyMaxMs: number;
  buckets: Record<string, number>;
}

export interface MetricsSnapshot {
  environment: string;
  uptime_s: number;
  started_at: string;
  requests_total: number;
  errors_4xx: number;
  errors_5xx: number;
  refusals_by_code: Record<string, number>;
  routes: Record<string, {
    count: number;
    errors_4xx: number;
    errors_5xx: number;
    latency_ms: { count: number; sum: number; max: number; buckets: Record<string, number> };
  }>;
}

export class Metrics {
  private routes = new Map<string, RouteStats>();
  private codes = new Map<string, number>();
  private startedAt = Date.now();
  private total = 0;
  private e4 = 0;
  private e5 = 0;

  observe(route: string, status: number, durationMs: number): void {
    this.total += 1;
    if (status >= 400 && status < 500) this.e4 += 1;
    if (status >= 500) this.e5 += 1;
    let r = this.routes.get(route);
    if (!r) {
      if (this.routes.size >= MAX_ROUTES) return;
      r = { count: 0, errors_4xx: 0, errors_5xx: 0, latencyCount: 0, latencySumMs: 0, latencyMaxMs: 0, buckets: {} };
      for (const b of LATENCY_BUCKETS_MS) r.buckets[`<=${b}ms`] = 0;
      r.buckets[">5000ms"] = 0;
      this.routes.set(route, r);
    }
    r.count += 1;
    if (status >= 400 && status < 500) r.errors_4xx += 1;
    if (status >= 500) r.errors_5xx += 1;
    const d = Math.max(0, durationMs);
    r.latencyCount += 1;
    r.latencySumMs += d;
    if (d > r.latencyMaxMs) r.latencyMaxMs = d;
    // Cumulative histogram: bucket <=N counts every observation <= N.
    let placed = false;
    for (const b of LATENCY_BUCKETS_MS) { if (d <= b) { r.buckets[`<=${b}ms`] += 1; placed = true; } }
    if (!placed) r.buckets[">5000ms"] += 1;
  }

  noteCode(code: string): void {
    if (!/^[a-z][a-z0-9_]{1,80}$/.test(code)) return;
    if (!this.codes.has(code) && this.codes.size >= MAX_CODES) return;
    this.codes.set(code, (this.codes.get(code) ?? 0) + 1);
  }

  snapshot(environment: string): MetricsSnapshot {
    const routes: MetricsSnapshot["routes"] = {};
    for (const [name, r] of this.routes) {
      routes[name] = {
        count: r.count,
        errors_4xx: r.errors_4xx,
        errors_5xx: r.errors_5xx,
        latency_ms: {
          count: r.latencyCount,
          sum: Number(r.latencySumMs.toFixed(3)),
          max: Number(r.latencyMaxMs.toFixed(3)),
          buckets: { ...r.buckets },
        },
      };
    }
    return {
      environment,
      uptime_s: Number(((Date.now() - this.startedAt) / 1000).toFixed(3)),
      started_at: new Date(this.startedAt).toISOString(),
      requests_total: this.total,
      errors_4xx: this.e4,
      errors_5xx: this.e5,
      refusals_by_code: Object.fromEntries(this.codes),
      routes,
    };
  }
}

export const metrics = new Metrics();
