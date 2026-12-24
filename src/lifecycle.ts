export class SerialWork {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task);
    this.tail = next.catch(() => undefined);
    return next;
  }
  async drain(): Promise<void> { await this.tail; }
  /** Resolves once nothing runs and nothing waits, including what was added meanwhile. */
  async idle(): Promise<void> { for (let seen: unknown; seen !== this.tail;) { seen = this.tail; await seen; } }
}
