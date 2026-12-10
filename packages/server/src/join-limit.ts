// Limits failed room joins per IP address (CLB-73), so nobody can try every room code in seconds.
// Pure bookkeeping: the caller gives the time, so tests use a fake clock.

/** Failed joins allowed per IP address within JOIN_FAILURE_WINDOW_MS. The next join attempt is refused. */
export const MAX_FAILED_JOINS = 10;
/** The window failed joins are counted over, in ms (a sliding minute). */
export const JOIN_FAILURE_WINDOW_MS = 60 * 1000;

export interface JoinLimiterOptions {
  readonly now: () => number;
  readonly maxFailures?: number;
  readonly windowMs?: number;
}

/**
 * Counts failed joins per IP over a sliding window. An IP with maxFailures failures in the last
 * windowMs is blocked until the oldest of them is windowMs old. Entries older than the window are
 * pruned, so the map only holds IPs that failed recently.
 */
export class JoinLimiter {
  private readonly now: () => number;
  private readonly maxFailures: number;
  private readonly windowMs: number;
  /** Times of each IP's recent failures, oldest first. At most maxFailures per IP. */
  private readonly failures = new Map<string, number[]>();
  private lastSweep: number;

  constructor(options: JoinLimiterOptions) {
    this.now = options.now;
    this.maxFailures = options.maxFailures ?? MAX_FAILED_JOINS;
    this.windowMs = options.windowMs ?? JOIN_FAILURE_WINDOW_MS;
    this.lastSweep = this.now();
  }

  /** This IP's failures still inside the window (pruning older ones). */
  private recent(ip: string, now: number): number[] {
    const times = this.failures.get(ip);
    if (!times) return [];
    while (times.length > 0 && times[0]! <= now - this.windowMs) times.shift();
    if (times.length === 0) this.failures.delete(ip);
    return times;
  }

  /** Whether this IP has used up its failed joins for now. */
  isBlocked(ip: string): boolean {
    return this.recent(ip, this.now()).length >= this.maxFailures;
  }

  /** Count one failed join from this IP. */
  recordFailure(ip: string): void {
    const now = this.now();
    this.sweep(now);
    const times = this.recent(ip, now);
    times.push(now);
    // Keep only as many as can matter: the newest maxFailures.
    if (times.length > this.maxFailures) times.splice(0, times.length - this.maxFailures);
    this.failures.set(ip, times);
  }

  /** At most once per window, drop every IP whose failures are all outside the window. */
  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const ip of [...this.failures.keys()]) this.recent(ip, now);
  }

  /** How many IPs are being tracked (for tests). */
  get trackedIps(): number {
    return this.failures.size;
  }
}
