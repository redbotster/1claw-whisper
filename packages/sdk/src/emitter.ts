/** Tiny typed event emitter, so the SDK also runs outside Node. */
export class Emitter<E extends Record<string, unknown[]>> {
  private readonly listeners = new Map<keyof E, Set<(...args: never[]) => void>>();

  on<K extends keyof E>(event: K, fn: (...args: E[K]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(fn as never);
    this.listeners.set(event, set);
    return () => this.off(event, fn);
  }

  once<K extends keyof E>(event: K, fn: (...args: E[K]) => void): () => void {
    const off = this.on(event, (...args) => {
      off();
      fn(...args);
    });
    return off;
  }

  off<K extends keyof E>(event: K, fn: (...args: E[K]) => void) {
    this.listeners.get(event)?.delete(fn as never);
  }

  emit<K extends keyof E>(event: K, ...args: E[K]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        (fn as unknown as (...a: E[K]) => void)(...args);
      } catch {
        // a listener's failure must not break delivery
      }
    }
  }
}
