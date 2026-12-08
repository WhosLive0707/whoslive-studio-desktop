// Studio's calls waiting on the engine, each with its own time limit (client.js CALLS). While the engine says it's busy
// (loading OBS's browser source, which can hold it for several seconds the first time after an update), no time limit
// runs: calls wait for it instead of failing, and each gets its whole limit again once it's free.

/** The longest the engine may stay busy before the limits run again anyway (a stuck engine still fails its calls). */
export const BUSY_CAP_MS = 60_000;

export class CallWaits {
  constructor({ limits = {}, fallbackMs = 30_000, busyCapMs = BUSY_CAP_MS, timers = { set: setTimeout, clear: clearTimeout } } = {}) {
    this.limits = limits;
    this.fallbackMs = fallbackMs;
    this.busyCapMs = busyCapMs;
    this.timers = timers;
    this.waiting = new Map();
    this.busy = false;
    this.cap = null;
  }

  get size() {
    return this.waiting.size;
  }

  /** A call sent to the engine: settles with its answer, or fails when the engine takes longer than its limit. */
  add(id, type) {
    return new Promise((resolve, reject) => {
      const w = { type, resolve, reject, timer: null };
      this.waiting.set(id, w);
      if (!this.busy) this.arm(id, w);
    });
  }

  arm(id, w) {
    w.timer = this.timers.set(() => {
      if (this.waiting.get(id) !== w) return;
      this.waiting.delete(id);
      w.reject(new Error(`The engine didn't answer (${w.type})`));
    }, this.limits[w.type] ?? this.fallbackMs);
  }

  /** The engine's answer to call `id`. False when nothing waits for it (it already failed its limit). */
  settle(id, ok, value) {
    const w = this.waiting.get(id);
    if (!w) return false;
    this.waiting.delete(id);
    this.timers.clear(w.timer);
    if (ok) w.resolve(value);
    else w.reject(value instanceof Error ? value : new Error(String(value || "Engine error")));
    return true;
  }

  /** The engine can't answer for a while: every limit stops (at most `busyCapMs`). */
  pause() {
    if (this.busy) return;
    this.busy = true;
    for (const w of this.waiting.values()) {
      this.timers.clear(w.timer);
      w.timer = null;
    }
    this.cap = this.timers.set(() => this.resume(), this.busyCapMs);
  }

  /** The engine answers again: every waiting call gets its whole limit from now. */
  resume() {
    if (!this.busy) return;
    this.busy = false;
    this.timers.clear(this.cap);
    this.cap = null;
    for (const [id, w] of this.waiting) if (!w.timer) this.arm(id, w);
  }

  /** The engine is gone: every waiting call fails with `err`. */
  failAll(err) {
    this.timers.clear(this.cap);
    this.cap = null;
    this.busy = false;
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of all) {
      this.timers.clear(w.timer);
      w.reject(err);
    }
  }
}
