// The jobs on mail: the checks run one at a time, new mail is handled beside them, and a few decisions at once.
// It lives in memory only: an interrupted run simply continues on the next tick.

export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly waiting = new Set<string>();
  private readonly beside = new Set<Promise<void>>();

  /** Runs a job at once, next to the one of the queue that runs: new mail is not to wait for a check. Never rejects. */
  addBeside(job: () => Promise<void>): Promise<void> {
    const run = job().catch((error: unknown) => console.error("Block Spam: job failed", error));
    this.beside.add(run);
    return run.finally(() => this.beside.delete(run));
  }

  /**
   * Adds a job. When a key is given and a job with the same key is still waiting
   * to start, the new job is dropped and false is returned.
   */
  add(job: () => Promise<void>, key?: string): boolean {
    if (key !== undefined) {
      if (this.waiting.has(key)) {
        return false;
      }
      this.waiting.add(key);
    }
    this.tail = this.tail.then(async () => {
      if (key !== undefined) {
        this.waiting.delete(key);
      }
      try {
        await job();
      } catch (error) {
        console.error("Block Spam: job failed", error);
      }
    });
    return true;
  }

  /** Resolves when every job added so far has finished. */
  async idle(): Promise<void> {
    await Promise.all([this.tail, ...this.beside]);
  }
}

/** Runs at most `limit` jobs at once, in the order they were given, and never two with the same key. */
export class Slots {
  private taken = 0;
  private readonly queue: (() => void)[] = [];
  private readonly last = new Map<string, Promise<void>>();

  constructor(private readonly limit: number) {}

  /** Settles as the job does. Jobs with an empty key do not wait for each other. */
  run(key: string, job: () => Promise<void>): Promise<void> {
    const before = this.last.get(key);
    const run = (async () => {
      await before;
      if (this.taken >= this.limit) {
        await new Promise<void>((resolve) => this.queue.push(resolve)); // The job that ends hands its place over.
      } else {
        this.taken += 1;
      }
      try {
        await job();
      } finally {
        const next = this.queue.shift();
        if (next === undefined) {
          this.taken -= 1;
        } else {
          next();
        }
      }
    })();
    if (key !== "") {
      const settled = run
        .catch(() => undefined)
        .then(() => {
          if (this.last.get(key) === settled) {
            this.last.delete(key);
          }
        });
      this.last.set(key, settled);
    }
    return run;
  }
}
