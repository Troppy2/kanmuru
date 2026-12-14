/** Commands an agent asked for together. They run one after another. */
interface Batch {
  /** Finished and not yet handed over. */
  outputs: string[];
  current: string;
  done: boolean;
  settled: Promise<void>;
}

/**
 * Runs an agent's commands without making it sit and wait: what takes long carries
 * on in the background, and its output is handed over when it is ready.
 */
export class Jobs {
  private batches = new Set<Batch>();
  private own = new AbortController();
  private signal: AbortSignal;
  private one: (command: string, signal: AbortSignal) => Promise<string>;
  private after: number;
  private moved: (command: string) => void;

  constructor(one: (command: string, signal: AbortSignal) => Promise<string>, after: number, moved: (command: string) => void, signal?: AbortSignal) {
    this.one = one;
    this.after = after;
    this.moved = moved;
    this.signal = signal ? AbortSignal.any([signal, this.own.signal]) : this.own.signal;
  }

  get busy(): boolean {
    return this.batches.size > 0;
  }

  /** Waits a little for the commands, then returns what there is to tell the agent. */
  async start(commands: string[]): Promise<string> {
    const batch: Batch = { outputs: [], current: commands[0], done: false, settled: Promise.resolve() };
    batch.settled = (async () => {
      for (const command of commands) {
        if (this.signal.aborted) break;
        batch.current = command;
        batch.outputs.push(await this.one(command, this.signal).catch((error: Error) => `$ ${command}\n${error.message}`));
      }
      batch.done = true;
    })();
    this.batches.add(batch);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([batch.settled, new Promise((resolve) => (timer = setTimeout(resolve, this.after)))]);
    clearTimeout(timer);
    if (!batch.done) this.moved(batch.current);
    return this.report();
  }

  /** Waits for everything still going. */
  async wait(): Promise<string> {
    await Promise.all([...this.batches].map((batch) => batch.settled));
    return this.report();
  }

  stop(): void {
    this.own.abort();
  }

  private report(): string {
    const parts: string[] = [];
    for (const batch of this.batches) {
      parts.push(...batch.outputs.splice(0));
      if (batch.done) this.batches.delete(batch);
      else parts.push(`Still running in the background: ${batch.current}\nDo not run it again. Carry on with other work: its output comes when it finishes.`);
    }
    return parts.join("\n\n");
  }
}
