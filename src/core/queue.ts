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

/** How a job takes its place, see Slots.run. */
interface Placing {
  /** It goes before the jobs that wait without it. */
  first?: boolean;
  /** Asked once no job with its key runs any more: other places to run it in, or null for these. */
  instead?: () => Slots | null;
}

/** So many jobs that go first are let before one that waits longer: then it has its turn, however many more come. */
const LET_BEFORE = 3;

/** Runs at most `limit` jobs at once, in the order they were given but for those that go first, and never two with the same key. */
export class Slots {
  private taken = 0;
  private readonly first: (() => void)[] = [];
  private readonly others: (() => void)[] = [];
  /** How many jobs that go first were let before the others since one of those had its turn. */
  private letBefore = 0;
  private readonly last = new Map<string, Promise<void>>();

  constructor(private readonly limit: number) {}

  /** Settles as the job does. Jobs with an empty key do not wait for each other. */
  run(key: string, job: () => Promise<void>, { first = false, instead }: Placing = {}): Promise<void> {
    const before = this.last.get(key);
    const run = (async () => {
      await before;
      const places = instead?.() ?? this;
      await places.enter(first);
      try {
        await job();
      } finally {
        places.leave();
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

  private async enter(first: boolean): Promise<void> {
    if (this.taken < this.limit) {
      this.taken += 1;
      return;
    }
    await new Promise<void>((resolve) => (first ? this.first : this.others).push(resolve)); // The job that ends hands its place over.
  }

  private leave(): void {
    const turn = this.others.length > 0 && (this.first.length === 0 || this.letBefore >= LET_BEFORE);
    const next = (turn ? this.others : this.first).shift();
    this.letBefore = turn || this.others.length === 0 ? 0 : this.letBefore + 1;
    if (next === undefined) {
      this.taken -= 1;
    } else {
      next();
    }
  }
}
