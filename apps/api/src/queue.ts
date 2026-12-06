/**
 * File de traitement des webhooks fournisseurs (Garmin push, notifications Polar…).
 * Le endpoint répond 200 immédiatement (exigence Garmin : < 30 s), puis le payload est traité ici
 * avec reprise exponentielle (1 s, 4 s, 16 s, 64 s, 256 s) et file d'échecs (dead letter).
 * En production : file persistante (ex. PostgreSQL SKIP LOCKED / Redis Streams) hébergée HDS.
 */
export interface Job<T = unknown> {
  id: string;
  kind: string;
  payload: T;
  attempts: number;
  nextAt: number;
  lastError?: string;
}

export class RetryQueue {
  private jobs: Job[] = [];
  readonly dead: Job[] = [];
  readonly done: string[] = [];
  private totalDone = 0;
  private totalDead = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private handler: (job: Job) => Promise<void> | void,
    private maxAttempts = 5,
    private opts: { maxHistory?: number; baseDelayMs?: number; onDead?: (job: Job) => void } = {},
  ) {}

  push(kind: string, payload: unknown) {
    const job: Job = { id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, kind, payload, attempts: 0, nextAt: Date.now() };
    this.jobs.push(job);
    this.kick();
    return job.id;
  }

  stats() {
    return { pending: this.jobs.length, dead: this.totalDead, done: this.totalDone };
  }

  private running = false;
  /** Un nouveau travail est traité tout de suite, même si un autre attend sa reprise plus tard. */
  private kick() {
    if (this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), 0);
  }

  private async tick() {
    this.timer = null;
    this.running = true;
    const maxHistory = this.opts.maxHistory ?? 500;
    const baseDelay = this.opts.baseDelayMs ?? 1000;
    const now = Date.now();
    const ready = this.jobs.filter((j) => j.nextAt <= now);
    for (const job of ready) {
      try {
        await this.handler(job);
        this.jobs = this.jobs.filter((j) => j !== job);
        this.totalDone++;
        this.done.push(job.id);
        if (this.done.length > maxHistory) this.done.splice(0, this.done.length - maxHistory);
      } catch (e) {
        job.attempts++;
        job.lastError = (e as Error).message;
        if (job.attempts >= this.maxAttempts) {
          this.jobs = this.jobs.filter((j) => j !== job);
          this.totalDead++;
          this.dead.push(job);
          if (this.dead.length > Math.min(200, maxHistory)) this.dead.splice(0, this.dead.length - Math.min(200, maxHistory));
          this.opts.onDead?.(job);
        } else job.nextAt = Date.now() + baseDelay * 4 ** (job.attempts - 1);
      }
    }
    this.running = false;
    if (this.jobs.length) {
      const next = Math.min(...this.jobs.map((j) => j.nextAt));
      this.timer = setTimeout(() => this.tick(), Math.max(0, next - Date.now()));
    }
  }
}
